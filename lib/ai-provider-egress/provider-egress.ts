import 'server-only';
import { appendProviderEgressAudit } from '../ai-egress-audit';
import { ANTHROPIC_MESSAGES_OFFICIAL_URL } from '../ai-providers/v2/anthropic-messages-official-transport';
import { OPENAI_RESPONSES_OFFICIAL_URL } from '../ai-providers/v2/openai-responses-official-transport';
import { evaluateRedactionRuntimeEvidence, evidenceHash as sha256, parseRedactionRuntimeIdentity } from '../ai-redaction-evidence';
import { egressIdentifierSpans, type EvaluateEgressInput } from '../ai-egress-gate';
import { createContentPreparation, isPreparedContentCurrent, readPreparedContent, type PreparationRunnerConfiguration, type PreparedContent } from '../ai-preparation/preparation-core';
import type { GenerativeCapabilityId } from '../ai-providers/fabric/contract';
import { buildDossierStepEntriesRequest, DOSSIER_STEP_ENTRIES_JSON_SCHEMA, type DossierStepEntriesRequest } from '../domain/documents/dossier-step-entries-contract';
import { dossierStepEntriesPlan, dossierStepEntriesPrompt, hasShortStepReferences } from '../domain/documents/dossier-step-entries-prompt';
import type { DossierStepMap } from '../domain/documents/dossier-step-map';
import { fixtureStepMap } from '../domain/documents/fixtures/dossier-step-entries-fixture';
import { isProviderEgressCapability, PROVIDER_EGRESS_ROUTES, type ProviderEgressCapability, type ProviderEgressProvider } from './provider-egress-routes';

export { PROVIDER_EGRESS_ROUTES };
export type { ProviderEgressCapability, ProviderEgressProvider, ProviderEgressRoute } from './provider-egress-routes';
export const PROVIDER_EGRESS_PROVIDERS: readonly ProviderEgressProvider[] = Object.freeze<ProviderEgressProvider[]>(['openai', 'anthropic']);
export type SyntheticTrialDocument = 'referto-endocrinologia' | 'dimissione-cardiologia' | 'consulenza-pneumologia';
export const SYNTHETIC_TRIAL_DOCUMENTS: readonly SyntheticTrialDocument[] =
    Object.freeze<SyntheticTrialDocument[]>(['referto-endocrinologia', 'dimissione-cardiologia', 'consulenza-pneumologia']);
const SYNTHETIC_TRIAL_CAPABILITY: ProviderEgressCapability = 'dossier_step_entries';
const PROVIDER_TIMEOUT_MS = 120_000;

export type OwnerDeclaration = Readonly<{ legalBasis: string; processorAgreement: string; retention: string }>;
export type ProviderEgressSettings = Readonly<{ enabled: Readonly<Record<ProviderEgressProvider, boolean>>; declaration: OwnerDeclaration | null }>;
export type ProviderEgressSettingsChange =
    | Readonly<{ kind: 'provider'; provider: ProviderEgressProvider; enabled: boolean }>
    | Readonly<{ kind: 'declare'; declaration: OwnerDeclaration }>
    | Readonly<{ kind: 'withdraw' }>;

type KnownIdentifiers = NonNullable<EvaluateEgressInput['knownIdentifiers']>;
type RedactionEvidence = Omit<Parameters<typeof evaluateRedactionRuntimeEvidence>[0], 'observed' | 'now'>;
type RedactionProof = Readonly<{ engineId: string; promotionEvidenceRef: string | null }>;
type Outgoing = Readonly<{ capability: ProviderEgressCapability; provider: ProviderEgressProvider; model: string; body: string; redactionProof: RedactionProof }>;
export type ProviderEgressDenial = 'input_invalid' | 'provider_disabled' | 'identifiers_in_clear' | 'redaction_unproven'
    | 'redaction_not_promoted' | 'capability_unsupported' | 'raw_media_forbidden' | 'declaration_missing' | 'model_unmeasured';
export type ProviderEgress =
    | (Outgoing & Readonly<{ kind: 'synthetic' }>)
    | (Outgoing & Readonly<{ kind: 'pseudonymized'; measure: string; prepared: PreparedContent }>)
    | Readonly<{ kind: 'denied'; reason: ProviderEgressDenial }>;
export type ProviderEgressFailure = 'input_invalid' | 'egress_changed' | 'credential_missing' | 'provider_failed' | 'response_invalid';
export class ProviderEgressError extends Error {
    constructor(readonly code: ProviderEgressFailure) {
        super(`Provider egress failed: ${code}`);
        this.name = 'ProviderEgressError';
    }
}

const OFF: ProviderEgressSettings = Object.freeze({ enabled: Object.freeze({ openai: false, anthropic: false }), declaration: null });
const SETTINGS_KEY = Symbol.for('mediflow.provider-egress.settings.v1');
const denied = (reason: ProviderEgressDenial): Extract<ProviderEgress, { kind: 'denied' }> => ({ kind: 'denied', reason });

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
        providers: PROVIDER_EGRESS_PROVIDERS.map((provider) => ({ provider, ...PROVIDER_EGRESS_ROUTES[SYNTHETIC_TRIAL_CAPABILITY][provider], enabled: settings.enabled[provider] })) };
}
export type ProviderEgressStatus = ReturnType<typeof providerEgressStatus>;

export function changeProviderEgressSettings(change: ProviderEgressSettingsChange): ProviderEgressSettings {
    const before = readProviderEgressSettings();
    const next: ProviderEgressSettings = change.kind === 'provider'
        ? { ...before, enabled: { ...before.enabled, [change.provider]: change.enabled } }
        : { ...before, declaration: change.kind === 'declare' ? { ...change.declaration } : null };
    processSettings().set('current', next);
    return next;
}

const UNSUPPORTED_SCHEMA_KEYS: readonly string[] = ['minItems', 'maxItems'];
const providerSchema = (schema: object): unknown => JSON.parse(JSON.stringify(schema), (key, value: unknown) =>
    UNSUPPORTED_SCHEMA_KEYS.includes(key) ? undefined : Object.freeze(value));
const OUTPUT_SCHEMAS: Readonly<Record<ProviderEgressCapability, unknown>> = Object.freeze({ dossier_step_entries: providerSchema(DOSSIER_STEP_ENTRIES_JSON_SCHEMA) });

const field = (value: unknown, key: string): unknown => Reflect.get(Object(value), key);
const list = (value: unknown, key: string): unknown[] => [field(value, key)].flat();
function textOf(value: unknown, type: string): string[] {
    const text = field(value, 'text');
    return field(value, 'type') === type && typeof text === 'string' ? [text] : [];
}

type Wire = Readonly<{
    url: string; key(): string | undefined; headers(key: string): Record<string, string>;
    body(model: string, input: string, name: string, schema: unknown): object;
    completed(reply: unknown): boolean; texts(reply: unknown): string[];
}>;
const WIRES: Readonly<Record<ProviderEgressProvider, Wire>> = Object.freeze({
    openai: Object.freeze<Wire>({
        url: OPENAI_RESPONSES_OFFICIAL_URL, key: () => process.env.OPENAI_API_KEY, headers: (key) => ({ authorization: `Bearer ${key}` }),
        body: (model, input, name, schema) => ({ model, input, store: false, text: { format: { type: 'json_schema', name, schema, strict: true } } }),
        completed: (reply) => field(reply, 'status') === 'completed',
        texts: (reply) => list(reply, 'output').flatMap((item) => list(item, 'content')).flatMap((part) => textOf(part, 'output_text')),
    }),
    anthropic: Object.freeze<Wire>({
        url: ANTHROPIC_MESSAGES_OFFICIAL_URL, key: () => process.env.ANTHROPIC_API_KEY, headers: (key) => ({ 'x-api-key': key, 'anthropic-version': '2023-06-01' }),
        body: (model, input, _name, schema) => ({ model, max_tokens: 16_000, messages: [{ role: 'user', content: input }], output_config: { format: { type: 'json_schema', schema } } }),
        completed: (reply) => field(reply, 'stop_reason') === 'end_turn',
        texts: (reply) => list(reply, 'content').flatMap((part) => textOf(part, 'text')),
    }),
});
const requestBody = (capability: ProviderEgressCapability, provider: ProviderEgressProvider, input: string) =>
    JSON.stringify(WIRES[provider].body(PROVIDER_EGRESS_ROUTES[capability][provider].model, input, capability, OUTPUT_SCHEMAS[capability]));

const RAW_MEDIA = /[Dd][Aa][Tt][Aa]:(?:(?:audio|image|video)\/|application\/(?:pdf|octet-stream)|[\w.+/;=-]*;base64,)|%PDF-|JVBERi0|iVBORw0KGgo|\/9j\/4AAQ|R0lGOD[ld]h|(?:UklGR|SUQz[BCD]|UEsDB)[A-Za-z0-9+/]{12}|\{\\rtf\d|RIFF[\s\S]{0,8}WAVE|fLaC|OggS|ID3[\x02-\x04]/u;
const plain = (text: string) => text.normalize('NFKC').replace(/\p{Cf}/gu, '');
const isRawMedia = (value: unknown) => typeof value === 'string' ? RAW_MEDIA.test(plain(value))
    : ArrayBuffer.isView(value) || [ArrayBuffer, SharedArrayBuffer, Blob].some((type) => value instanceof type);

const NO_EVIDENCE: RedactionEvidence = Object.freeze({ validation: null, validationSha256: '', corpus: null, corpusSha256: '', rollout: null });
type ProvenInput = Readonly<{ capability: ProviderEgressCapability; input: string; prepared: PreparedContent; redactionProof: RedactionProof; promotedUntil: number }>;
const provenInputs = new WeakMap<PreparedContent, ProvenInput>();

export function createProviderEgressPreparation(task: Readonly<{ capability: ProviderEgressCapability; request: DossierStepEntriesRequest }>,
    configuration: PreparationRunnerConfiguration, signal?: AbortSignal, known?: KnownIdentifiers,
    redactionEvidence: RedactionEvidence = NO_EVIDENCE): Readonly<{ ready: Promise<PreparedContent>; close(): Promise<void> }> {
    const { capability, request } = task;
    const { documentType, documentDate, steps = [] } = request;
    if (!isProviderEgressCapability(capability) || !hasShortStepReferences(steps)
        || [request, documentType, documentDate, ...steps.map(({ text }) => text)].some(isRawMedia)) throw new ProviderEgressError('input_invalid');
    let input = '';
    const job = createContentPreparation(dossierStepEntriesPlan(request), configuration, (redacted) => ({ input: input = redacted }), signal, known);
    const ready = job.ready.then((prepared) => {
        const read = readPreparedContent(prepared);
        read.assertNoClearIdentifiers(input);
        const identity = parseRedactionRuntimeIdentity(read.redactionIdentity);
        if (!identity) return prepared;
        const { status, identityDigest, expiresAt } = evaluateRedactionRuntimeEvidence({ ...redactionEvidence, observed: identity, now: Date.now() });
        const [promotionEvidenceRef, promotedUntil] = status === 'valid' ? [identityDigest, Number(expiresAt)] : [null, 0];
        provenInputs.set(prepared, { capability, input, prepared, redactionProof: Object.freeze({ engineId: identity.adapter, promotionEvidenceRef }), promotedUntil });
        return prepared;
    });
    void ready.catch(() => {});
    return { ready, close: job.close };
}

const isCurrent = (prepared: unknown): prepared is PreparedContent => isPreparedContentCurrent(prepared);
const provenInput = (prepared: unknown) => isCurrent(prepared) ? provenInputs.get(prepared) : undefined;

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

const SYNTHETIC_PROOF: RedactionProof = Object.freeze({ engineId: 'synthetic_fixture', promotionEvidenceRef: null });
const syntheticKey = (provider: ProviderEgressProvider, body: string) => `${provider}\0${sha256(body)}`;
let syntheticInputs: ReadonlyMap<string, string> | undefined;
function registeredSyntheticInput(provider: ProviderEgressProvider, body: string): string | undefined {
    syntheticInputs ??= new Map(PROVIDER_EGRESS_PROVIDERS.flatMap((registered) => SYNTHETIC_TRIAL_DOCUMENTS.map((document): [string, string] => {
        const { input } = syntheticTrialInput(document);
        return [syntheticKey(registered, requestBody(SYNTHETIC_TRIAL_CAPABILITY, registered, input)), input];
    })));
    return syntheticInputs.get(syntheticKey(provider, body));
}

function bodyTexts(value: unknown): string[] {
    if (typeof value === 'string') return [plain(value)];
    const entries: [string, unknown][] = Object.entries(Object(value));
    return entries.flatMap(([key, child]) => [plain(key), ...bodyTexts(child)]);
}

export type ProviderEgressRequest = Readonly<{ provider: ProviderEgressProvider; capability?: GenerativeCapabilityId }>
    & (Readonly<{ input: unknown }> | Readonly<{ prepared: unknown }>);

export function prepareProviderEgress({ provider, capability = SYNTHETIC_TRIAL_CAPABILITY, ...source }: ProviderEgressRequest): ProviderEgress {
    const { input: trial, prepared }: Readonly<{ input?: unknown; prepared?: unknown }> = source;
    const synthetic = !('prepared' in source);
    if (capability === 'ocr' || [trial, prepared].some(isRawMedia)) return denied('raw_media_forbidden');
    if (!isProviderEgressCapability(capability)) return denied('capability_unsupported');
    if (!PROVIDER_EGRESS_PROVIDERS.includes(provider) || (synthetic && typeof trial !== 'string')) return denied('input_invalid');
    const proven = provenInput(prepared);
    const input = synthetic ? trial : proven?.input;
    if (typeof input !== 'string') return denied('redaction_unproven');
    const body = requestBody(capability, provider, input);
    const texts = bodyTexts(JSON.parse(body));
    const settings = readProviderEgressSettings();
    const { model, clinicalMeasure } = PROVIDER_EGRESS_ROUTES[capability][provider];
    if (texts.some(isRawMedia)) return denied('raw_media_forbidden');
    if (!settings.enabled[provider]) return denied('provider_disabled');
    if (texts.some((text) => egressIdentifierSpans({ text }).length > 0)) return denied('identifiers_in_clear');
    if (registeredSyntheticInput(provider, body)) return { kind: 'synthetic', capability, provider, model, body, redactionProof: SYNTHETIC_PROOF };
    if (proven?.capability !== capability) return denied('redaction_unproven');
    if (proven.promotedUntil <= Date.now()) return denied('redaction_not_promoted');
    if (!settings.declaration) return denied('declaration_missing');
    if (!clinicalMeasure) return denied('model_unmeasured');
    return { kind: 'pseudonymized', capability, provider, model, body, prepared: proven.prepared, measure: clinicalMeasure, redactionProof: proven.redactionProof };
}

export async function sendToProvider(egress: Exclude<ProviderEgress, { kind: 'denied' }>, confirmedSha256: string,
    signal: AbortSignal = new AbortController().signal): Promise<string> {
    const { capability, provider, body } = egress;
    const source = egress.kind === 'synthetic' ? { input: registeredSyntheticInput(provider, body) } : { prepared: egress.prepared };
    const current = prepareProviderEgress({ capability, provider, ...source });
    if (current.kind === 'denied' || current.kind !== egress.kind || current.body !== body || sha256(body) !== confirmedSha256) throw new ProviderEgressError('egress_changed');
    const wire = WIRES[current.provider];
    const key = wire.key();
    if (!key) throw new ProviderEgressError('credential_missing');
    appendProviderEgressAudit({ payload: current.body, provider: current.provider, capability: current.capability, model: current.model, dataClass: current.kind });
    const reply: unknown = await fetch(wire.url, { method: 'POST', headers: { 'content-type': 'application/json', ...wire.headers(key) }, body: current.body,
        redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(PROVIDER_TIMEOUT_MS)]) })
        .then((response) => response.ok ? response.json() : Promise.reject(new ProviderEgressError('provider_failed')))
        .catch(() => { throw new ProviderEgressError('provider_failed'); });
    const texts = wire.texts(reply);
    if (!wire.completed(reply) || texts.length !== 1) throw new ProviderEgressError('response_invalid');
    return texts[0];
}

export type CloudEgressPortRequest = Readonly<{
    capability: GenerativeCapabilityId; provider: ProviderEgressProvider;
    payloadKind: 'redacted_text' | 'synthetic_trial'; preparedHandle: unknown; syntheticInput?: string;
}>;
export type CloudEgressPortOutcome =
    | (Omit<Outgoing, 'body'> & Readonly<{ kind: 'admitted'; bodySha256: string;
        execute(confirmedSha256: string, signal?: AbortSignal): Promise<Readonly<{ content: string; latencyMs: number }>> }>)
    | Extract<ProviderEgress, { kind: 'denied' }>;

export function evaluateCloudEgressPort({ capability, provider, payloadKind, preparedHandle, syntheticInput }: CloudEgressPortRequest): CloudEgressPortOutcome {
    const sources = { synthetic_trial: { input: syntheticInput ?? preparedHandle }, redacted_text: { prepared: preparedHandle } };
    if (!Object.hasOwn(sources, payloadKind)) return denied('input_invalid');
    const egress = prepareProviderEgress({ capability, provider, ...sources[payloadKind] });
    if (egress.kind === 'denied') return egress;
    return { kind: 'admitted', capability: egress.capability, provider, model: egress.model, bodySha256: sha256(egress.body), redactionProof: egress.redactionProof,
        async execute(confirmedSha256, signal) {
            const started = performance.now();
            const content = await sendToProvider(egress, confirmedSha256, signal);
            return { content, latencyMs: performance.now() - started };
        } };
}
