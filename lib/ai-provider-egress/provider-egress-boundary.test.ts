void import.meta.url;
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { mockOrdinaryModule } from '../chatgpt-execution/ordinary-module.test-support.ts';
import * as realQualifiedModels from '../ai-providers/v2/provider-qualified-models.ts';
import {
    REDACTION_RUNTIME_ADAPTER, REDACTION_RUNTIME_FILES, REDACTION_RUNTIME_MODEL, REDACTION_RUNTIME_PACKAGES,
    REDACTION_RUNTIME_REVISION, REDACTION_RUNTIME_SCHEMA, REDACTION_WORKER_SHA256,
} from '../redaction-runtime-identity.ts';

const FICTIONAL_NAME = 'Bea Riva';
const QUALIFIED = Object.freeze({ schema: REDACTION_RUNTIME_SCHEMA, adapter: REDACTION_RUNTIME_ADAPTER, model: REDACTION_RUNTIME_MODEL,
    revision: REDACTION_RUNTIME_REVISION, workerSha256: REDACTION_WORKER_SHA256, pythonSha256: 'a'.repeat(64),
    packages: REDACTION_RUNTIME_PACKAGES, files: REDACTION_RUNTIME_FILES });
const recognizer = { observed: QUALIFIED as unknown, fails: false, firstOnly: false };
mockOrdinaryModule(import.meta.url, '../gliner-redaction-runner', { namedExports: {
    readGlinerRuntimeObservation: () => recognizer.observed,
    createGlinerRedactionRunner: () => ({
        async extract(text: string) {
            if (recognizer.fails) throw new Error('recognizer_unavailable');
            const found = [...text.matchAll(new RegExp(FICTIONAL_NAME, 'gu'))].map((match) => ({
                type: 'person', start: match.index, end: match.index + FICTIONAL_NAME.length, text: FICTIONAL_NAME, confidence: 1 }));
            return recognizer.firstOnly ? found.slice(0, 1) : found;
        },
        async close() {},
    }),
} });

const MEASURE = { bench: 'dossier-step-entries.banco-v1', measuredOn: '2026-12-06', totalFacts: 210, completeFacts: 170, wrongWithoutDoubt: 0, readableNames: 0 };
const measuredRows = realQualifiedModels.qualifyProviderModels([
    { providerId: 'openai', operation: 'dossier_step_entries', model: 'gpt-6.2-astra', dataUses: ['synthetic_nonclinical', 'redacted_clinical'],
        maxOutputTokens: 16_000, effort: null, structuredOutput: true, timeoutMs: 120_000,
        qualification: { documentedOn: '2026-12-06', source: 'misura sintetica di prova', measure: MEASURE } },
    { providerId: 'anthropic', operation: 'dossier_step_entries', model: 'claude-opus-5-5', dataUses: ['synthetic_nonclinical', 'redacted_clinical'],
        maxOutputTokens: 16_000, effort: 'medium', structuredOutput: true, timeoutMs: 120_000,
        qualification: { documentedOn: '2026-12-06', source: 'misura sintetica di prova', measure: MEASURE } },
]);
const qualifiedTable = { rows: measuredRows };
mockOrdinaryModule(import.meta.url, '../ai-providers/v2/provider-qualified-models', { namedExports: {
    ...realQualifiedModels,
    get QUALIFIED_PROVIDER_MODELS() { return qualifiedTable.rows; },
    qualifiedProviderModel: (...args: Parameters<typeof realQualifiedModels.qualifiedProviderModel>) => realQualifiedModels.qualifiedModelsFrom(qualifiedTable.rows).qualifiedProviderModel(...args),
    qualifiedOperationModel: (...args: Parameters<typeof realQualifiedModels.qualifiedOperationModel>) => realQualifiedModels.qualifiedModelsFrom(qualifiedTable.rows).qualifiedOperationModel(...args),
} });

const { createProviderEgressBoundary } = await import('./provider-egress-boundary.ts');
type ProviderEgressRequest = import('./provider-egress-boundary.ts').ProviderEgressRequest;
const { createProviderEgressConsentRegistry } = await import('./provider-egress-consent.ts');
const { applyProviderEgressSettingsChange, defaultProviderEgressSettings } = await import('./provider-egress-settings.ts');
const { createContentPreparation, readPreparedContent } = await import('../ai-preparation/preparation-core.ts');
const { emissionPlan, emissionUnit } = await import('../ai-preparation/emission-plan.ts');
const { appendProviderEgressAudit, getEgressGateAuditPath } = await import('../ai-egress-audit.ts');
const { readRedactionReadiness } = await import('../ai-preparation/redaction-readiness.ts');
const { redactionIdentityDigest } = await import('../ai-redaction-evidence.ts');
const { prepareDossierStepEntriesForProvider, runDossierStepEntriesWithProvider } = await import('../ai-providers/fabric/dossier-step-entries-provider-operation.ts');
const { fixtureStepMap, withStepText } = await import('../domain/documents/fixtures/dossier-step-entries-fixture.ts');
const { syntheticStepSource } = await import('./synthetic-step-documents.ts');
const { parseDossierStepEntriesResponse } = await import('../domain/documents/dossier-step-entries-contract.ts');
const { verifyDossierStepEntries } = await import('../domain/documents/dossier-step-entries-verifier.ts');
const { evaluateSettingsWrite } = await import('../security/settings-write-policy.ts');
const { ANTHROPIC_MESSAGES_OFFICIAL_URL } = await import('../ai-providers/v2/anthropic-messages-official-transport.ts');
const { OPENAI_RESPONSES_OFFICIAL_URL } = await import('../ai-providers/v2/openai-responses-official-transport.ts');

for (const name of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'MEDIFLOW_ANTHROPIC_KEY_SCOPE', 'MEDIFLOW_ANTHROPIC_WORKSPACE_ID']) delete process.env[name];
const root = mkdtempSync(path.join(os.tmpdir(), 'mediflow-provider-egress-'));
const previousDataDir = process.env.MEDIFLOW_DATA_DIR;
after(() => {
    if (previousDataDir === undefined) delete process.env.MEDIFLOW_DATA_DIR; else process.env.MEDIFLOW_DATA_DIR = previousDataDir;
    rmSync(root, { recursive: true, force: true });
});
let dataDirs = 0;
function freshDataDir(): string {
    const directory = path.join(root, `data-${++dataDirs}`);
    process.env.MEDIFLOW_DATA_DIR = directory;
    return directory;
}

const configuration = { pythonExecutable: '/synthetic/python', workerPath: '/synthetic/worker', modelDirectory: '/synthetic/model' };
const SESSION = 'session_synthetic';
const ENV: Record<string, string> = { ANTHROPIC_API_KEY: 'sk-ant-api03-SYNTHETIC_SENTINEL_KEY_0123456789',
    OPENAI_API_KEY: 'sk-proj-SYNTHETIC_OPENAI_SENTINEL_0123456789', MEDIFLOW_ANTHROPIC_KEY_SCOPE: 'workspace_scoped',
    MEDIFLOW_ANTHROPIC_WORKSPACE_ID: 'wrkspc_SyntheticWorkspace0123456789' };
const DECLARATION = { kind: 'declare' as const, legalBasis: 'Base giuridica sintetica di prova', processorAgreement: 'Accordo sintetico di prova',
    retention: 'Ritenzione sintetica di prova', declaredAt: '2026-12-06T10:00:00.000Z' };

function enabled(provider: 'openai' | 'anthropic', declared = false) {
    let settings = applyProviderEgressSettingsChange(defaultProviderEgressSettings(), { kind: 'function', functionId: 'dossier_step_entries', provider, enabled: true });
    if (declared) settings = applyProviderEgressSettingsChange(settings, DECLARATION);
    return settings;
}

type ReadinessRequest = Readonly<{ observed: unknown; recognizer: string; dataClass: string }>;
type Readiness = { evidenceDigest: string; assertUnchanged(): void };
const qualifiedReadiness = ({ observed }: ReadinessRequest): Readiness => {
    if (!observed || redactionIdentityDigest(observed as typeof QUALIFIED) !== redactionIdentityDigest(QUALIFIED)) throw new Error('redaction_observation_mismatch');
    return { evidenceDigest: 'e'.repeat(64), assertUnchanged() {} };
};

type ProviderReply = (input: string) => string;
function modelOutputFrom(input: string): string {
    const placeholder = (step: string, role: string) => {
        const line = input.split('\n').find((candidate) => candidate.startsWith(`[${step}] `)) ?? '';
        return line.match(new RegExp(`\\[\\[MF_${role}[^\\]]*\\]\\]`, 'u'))?.[0] ?? '';
    };
    return JSON.stringify({ abstention: 'none', documentDate: placeholder('1.1', 'GG'), entries: [
        { kind: 'diagnosis', concept: 'ipotiroidismo', subject: 'patient', reportedBy: 'physician', status: 'present',
            eventDate: placeholder('2.2', 'GG'), dose: '', steps: ['2.2'] },
        { kind: 'anamnesis', concept: `stanchezza riferita da ${placeholder('1.1', 'P[A-Z]{2}[0-9]+')}`, subject: 'patient', reportedBy: 'sister',
            status: 'present', eventDate: '', dose: '', steps: ['1.3'] },
    ] });
}

function counting(reply: ProviderReply = modelOutputFrom) {
    const calls: { url: string; body: string; headers: Record<string, string> }[] = [];
    const fetch = async (url: string, init: RequestInit) => {
        const body = String(init.body);
        calls.push({ url, body, headers: Object.fromEntries(new Headers(init.headers).entries()) });
        const request = JSON.parse(body) as { model: string; input?: string; messages?: { content: string }[] };
        const input = request.input ?? request.messages?.[0].content ?? '';
        const text = reply(input);
        if (url.includes('anthropic')) {
            return new Response(JSON.stringify({ id: 'msg_synthetic_1', type: 'message', role: 'assistant', model: request.model,
                content: [{ type: 'thinking', thinking: '', signature: 'synthetic-signature' }, { type: 'text', text }],
                stop_reason: 'end_turn', stop_sequence: null, stop_details: null,
                usage: { input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }),
            { status: 200, headers: { 'anthropic-workspace-id': ENV.MEDIFLOW_ANTHROPIC_WORKSPACE_ID } });
        }
        return new Response(JSON.stringify({ id: 'resp_synthetic_1', object: 'response', status: 'completed', model: request.model,
            output: [{ id: 'msg_synthetic_1', type: 'message', status: 'completed', role: 'assistant',
                content: [{ type: 'output_text', text, annotations: [] }] }],
            usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 20,
                output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 30 } }), { status: 200 });
    };
    return { calls, fetch };
}

function harness(options: { settings?: ReturnType<typeof enabled>; readSettings?: () => Promise<ReturnType<typeof enabled>>;
    readiness?: (request: ReadinessRequest) => Readiness; reply?: ProviderReply; clock?: () => number; env?: Record<string, string>;
    fetch?: (url: string, init: RequestInit) => Promise<Response> } = {}) {
    const transport = counting(options.reply);
    const consents = createProviderEgressConsentRegistry(options.clock ?? (() => performance.now()));
    const settings = options.settings ?? defaultProviderEgressSettings();
    const env = options.env ?? ENV;
    const boundary = createProviderEgressBoundary({
        readSettings: options.readSettings ?? (async () => settings),
        readReadiness: (request) => (options.readiness ?? qualifiedReadiness)(request),
        appendAudit: (record) => appendProviderEgressAudit(record),
        consents,
        sources: { now: () => Date.now(), readEnv: (name: string) => env[name],
            fetch: async (url: string, init: RequestInit) => { if (options.fetch) { transport.calls.push({ url, body: String(init.body), headers: {} }); return options.fetch(url, init); } return transport.fetch(url, init); } },
    });
    return { boundary, consents, transport };
}

const syntheticSource = () => syntheticStepSource('referto-endocrinologia');
function clinicalSource() {
    const base = fixtureStepMap('referto-endocrinologia');
    const map = withStepText(base, 1, 1, `Referto sintetico per ${FICTIONAL_NAME}. Documento chiuso il 08/02/2026.`);
    return { map, currentSourceSha256: map.sourceSha256 };
}

async function prepared(source: Parameters<typeof prepareDossierStepEntriesForProvider>[0] = clinicalSource()) {
    const result = await prepareDossierStepEntriesForProvider(source, { configuration });
    assert.equal(result.kind, 'prepared');
    return result as Extract<typeof result, { kind: 'prepared' }>;
}

function consent(h: ReturnType<typeof harness>, ready: Awaited<ReturnType<typeof prepared>>, provider: 'openai' | 'anthropic', grant = true) {
    const model = provider === 'openai' ? 'gpt-6.2-astra' : 'claude-opus-5-5';
    const disclosure = h.consents.disclose({ sessionRef: SESSION, functionId: 'dossier_step_entries', provider, model,
        dataClass: ready.dataClass, payloadSha256: ready.preview.payloadSha256, payloadBytes: ready.preview.payloadBytes });
    if (grant) h.consents.grant(disclosure.consentId, disclosure.revision, SESSION);
    return disclosure;
}

const run = (h: ReturnType<typeof harness>, ready: Awaited<ReturnType<typeof prepared>>, provider: 'openai' | 'anthropic', consentId: string) =>
    runDossierStepEntriesWithProvider(ready, { boundary: h.boundary, provider, consentId, sessionRef: SESSION });

function auditRows(): Record<string, unknown>[] {
    const file = getEgressGateAuditPath();
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
}

for (const provider of ['anthropic', 'openai'] as const) {
    test(`${provider}: i passi pseudonimizzati escono una volta, la risposta si ripristina in locale e passa dalla stessa verifica`, async () => {
        freshDataDir();
        const logs: string[] = [];
        const originals = { log: console.log, warn: console.warn, error: console.error, info: console.info };
        for (const key of Object.keys(originals) as (keyof typeof originals)[]) console[key] = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
        try {
            const h = harness({ settings: enabled(provider, true) });
            const ready = await prepared();
            assert.equal(ready.dataClass, 'redacted_clinical');
            assert.doesNotMatch(ready.preview.text, /Bea Riva|\bRiva\b|08\/02\/2026/u);
            const outcome = await run(h, ready, provider, consent(h, ready, provider).consentId);
            assert.equal(outcome.kind, 'verified', JSON.stringify(outcome));
            const result = outcome as Extract<typeof outcome, { kind: 'verified' }>;
            assert.equal(h.transport.calls.length, 1);
            const [call] = h.transport.calls;
            assert.equal(call.url, provider === 'openai' ? OPENAI_RESPONSES_OFFICIAL_URL : ANTHROPIC_MESSAGES_OFFICIAL_URL);
            const body = JSON.parse(call.body);
            assert.equal(body.model, provider === 'openai' ? 'gpt-6.2-astra' : 'claude-opus-5-5');
            assert.equal(provider === 'openai' ? body.text.format.type : body.output_config.format.type, 'json_schema');
            assert.equal(provider === 'openai' ? body.input : body.messages[0].content, ready.preview.text);
            assert.equal(result.receipt.venue, 'cloud');
            assert.equal(result.receipt.fallbackCount, 0);
            assert.equal(result.receipt.provider, provider);
            const concept = result.verification.entries.find((item) => item.entry.kind === 'anamnesis')?.entry.concept ?? '';
            assert.match(concept, new RegExp(FICTIONAL_NAME, 'u'));
            const expected = parseDossierStepEntriesResponse({ abstention: 'none', documentDate: '08/02/2026', entries: [
                { kind: 'diagnosis', concept: 'ipotiroidismo', subject: 'patient', reportedBy: 'physician', status: 'present', eventDate: '30/01/2026', dose: '', steps: ['2.2'] },
                { kind: 'anamnesis', concept: `stanchezza riferita da ${FICTIONAL_NAME}`, subject: 'patient', reportedBy: 'sister', status: 'present', eventDate: '', dose: '', steps: ['1.3'] },
            ] });
            assert.ok(expected.ok);
            assert.deepEqual(result.verification, verifyDossierStepEntries({ map: ready.source.map, currentSourceSha256: ready.source.currentSourceSha256,
                response: expected.response, verifiedDocumentDate: null }));
            const leaks = [call.body, JSON.stringify(call.headers), JSON.stringify(result.receipt), readFileSync(getEgressGateAuditPath(), 'utf8'), logs.join('\n')];
            for (const surface of leaks) assert.doesNotMatch(surface, /Bea Riva|\bRiva\b|08\/02\/2026|30\/01\/2026/u);
            assert.deepEqual(auditRows().map((row) => [row.provider, row.lane, row.status]),
                [[provider, 'dossier_step_entries', 'allowed'], [provider, 'dossier_step_entries', 'completed']]);
            assert.ok(auditRows().every((row) => row.payloadSha256 === ready.preview.payloadSha256));
            await ready.close();
        } finally { Object.assign(console, originals); }
    });
}

test('funzione spenta in origine: nessuna chiamata e diniego osservabile', async () => {
    freshDataDir();
    const h = harness();
    const ready = await prepared(syntheticSource());
    assert.deepEqual(await run(h, ready, 'anthropic', consent(h, ready, 'anthropic').consentId), { kind: 'denied', code: 'function_disabled' });
    assert.equal(h.transport.calls.length, 0);
    const other = harness({ settings: enabled('openai') });
    assert.deepEqual(await run(other, ready, 'anthropic', consent(other, ready, 'anthropic').consentId), { kind: 'denied', code: 'function_disabled' });
    assert.equal(other.transport.calls.length, 0);
    await ready.close();
});

test('dati dei pazienti negati senza dichiarazione del titolare, anche con tutto il resto in ordine', async () => {
    freshDataDir();
    for (const provider of ['openai', 'anthropic'] as const) {
        const h = harness({ settings: enabled(provider) });
        const ready = await prepared();
        assert.equal(ready.dataClass, 'redacted_clinical');
        assert.deepEqual(await run(h, ready, provider, consent(h, ready, provider).consentId), { kind: 'denied', code: 'controller_declaration_missing' });
        assert.equal(h.transport.calls.length, 0);
        await ready.close();
    }
    const synthetic = harness({ settings: enabled('anthropic') });
    const ready = await prepared(syntheticSource());
    assert.equal(ready.dataClass, 'synthetic_nonclinical');
    assert.equal((await run(synthetic, ready, 'anthropic', consent(synthetic, ready, 'anthropic').consentId)).kind, 'verified');
    assert.equal(synthetic.transport.calls.length, 1);
    await ready.close();
    const withdrawn = applyProviderEgressSettingsChange(enabled('anthropic', true), { kind: 'withdraw_declaration' });
    assert.equal(withdrawn.controllerDeclaration, null);
    assert.equal(defaultProviderEgressSettings().controllerDeclaration, null);
    assert.deepEqual(defaultProviderEgressSettings().functions, { dossier_step_entries: { openai: false, anthropic: false } });
});

test('evidenza di pseudonimizzazione assente o riconoscitore diverso: nessuna chiamata, nessun ripiego sulle regole', async () => {
    freshDataDir();
    const real = harness({ settings: enabled('anthropic', true), readiness: ({ observed }) => readRedactionReadiness(observed as never) });
    let ready = await prepared();
    assert.deepEqual(await run(real, ready, 'anthropic', consent(real, ready, 'anthropic').consentId), { kind: 'denied', code: 'redaction_evidence_denied' });
    assert.equal(real.transport.calls.length, 0);
    await ready.close();

    for (const observed of [null, { ...QUALIFIED, revision: '0'.repeat(40) }]) {
        recognizer.observed = observed;
        const h = harness({ settings: enabled('anthropic', true) });
        ready = await prepared();
        assert.deepEqual(await run(h, ready, 'anthropic', consent(h, ready, 'anthropic').consentId), { kind: 'denied', code: 'redaction_evidence_denied' });
        assert.equal(h.transport.calls.length, 0);
        await ready.close();
    }
    recognizer.observed = QUALIFIED;

    recognizer.fails = true;
    try {
        assert.deepEqual(await prepareDossierStepEntriesForProvider(clinicalSource(), { configuration }), { kind: 'abstained', reason: 'preparation_failed' });
    } finally { recognizer.fails = false; }
});

test('un identificativo rimasto in chiaro blocca la preparazione e quindi l\'invio', async () => {
    freshDataDir();
    const base = fixtureStepMap('referto-endocrinologia');
    const map = withStepText(withStepText(base, 1, 1, `Referto sintetico per ${FICTIONAL_NAME}.`), 1, 2, `Colloquio con ${FICTIONAL_NAME}.`);
    recognizer.firstOnly = true;
    try {
        const outcome = await prepareDossierStepEntriesForProvider({ map, currentSourceSha256: map.sourceSha256 }, { configuration });
        assert.deepEqual(outcome, { kind: 'abstained', reason: 'preparation_failed' });
    } finally { recognizer.firstOnly = false; }
});

test('consenso scaduto, testo cambiato dopo il consenso, richiesta duplicata e consenso non confermato: nessuna chiamata in più', async () => {
    freshDataDir();
    let now = 0;
    const h = harness({ settings: enabled('anthropic', true), clock: () => now });
    const first = await prepared();
    const expired = consent(h, first, 'anthropic');
    now = 300_001;
    assert.deepEqual(await run(h, first, 'anthropic', expired.consentId), { kind: 'denied', code: 'consent_expired' });

    now = 0;
    const changedSource = clinicalSource();
    const changed = await prepared({ ...changedSource, map: withStepText(changedSource.map, 2, 1, 'Testo cambiato dopo il consenso.') });
    const forFirst = consent(h, first, 'anthropic');
    assert.deepEqual(await run(h, changed, 'anthropic', forFirst.consentId), { kind: 'denied', code: 'consent_mismatch' });

    const notGranted = consent(h, first, 'anthropic', false);
    assert.deepEqual(await run(h, first, 'anthropic', notGranted.consentId), { kind: 'denied', code: 'consent_missing' });
    assert.equal(h.transport.calls.length, 0);

    const once = consent(h, first, 'anthropic');
    assert.equal((await run(h, first, 'anthropic', once.consentId)).kind, 'verified');
    assert.deepEqual(await run(h, first, 'anthropic', once.consentId), { kind: 'denied', code: 'consent_used' });
    assert.equal(h.transport.calls.length, 1);
    assert.throws(() => h.consents.disclose({ sessionRef: SESSION, functionId: 'dossier_step_entries', provider: 'anthropic', model: 'claude-opus-5-5',
        dataClass: 'redacted_clinical', payloadSha256: 'not-a-digest', payloadBytes: 1 }), /consent_missing/u);
    await first.close(); await changed.close();
});

test('audit non scrivibile: la richiesta non parte', async () => {
    const directory = freshDataDir();
    writeFileSync(directory, 'non una cartella');
    const h = harness({ settings: enabled('openai', true) });
    const ready = await prepared();
    assert.deepEqual(await run(h, ready, 'openai', consent(h, ready, 'openai').consentId), { kind: 'denied', code: 'audit_unavailable' });
    assert.equal(h.transport.calls.length, 0);
    await ready.close();
});

test('un segnaposto alterato nella risposta fa scartare la risposta', async () => {
    freshDataDir();
    const tamper = (input: string) => modelOutputFrom(input).replace(/(\[\[MF_GG[+-][0-9]+_)[a-z2-7]{8}/u, '$1aaaaaaaa');
    const h = harness({ settings: enabled('anthropic', true), reply: tamper });
    const ready = await prepared();
    const outcome = await run(h, ready, 'anthropic', consent(h, ready, 'anthropic').consentId);
    assert.equal(outcome.kind, 'response_discarded');
    assert.equal(h.transport.calls.length, 1);
    const partly = (input: string) => {
        const value = JSON.parse(modelOutputFrom(input));
        const good = value.documentDate as string;
        value.entries[1].concept = `${value.entries[1].concept} e ${good.replace(/_[a-z2-7]{8}\]\]$/u, '_aaaaaaaa]]')}`;
        return JSON.stringify(value);
    };
    const mixed = harness({ settings: enabled('anthropic', true), reply: partly });
    const third = await prepared();
    assert.equal((await run(mixed, third, 'anthropic', consent(mixed, third, 'anthropic').consentId)).kind, 'response_discarded');
    await third.close();
    const leaked = harness({ settings: enabled('anthropic', true), reply: (input) => modelOutputFrom(input).replace('ipotiroidismo', `ipotiroidismo di ${FICTIONAL_NAME}`) });
    const again = await prepared();
    assert.equal((await run(leaked, again, 'anthropic', consent(leaked, again, 'anthropic').consentId)).kind, 'response_discarded');
    await ready.close(); await again.close();
});

test('la chiave delle impostazioni non si scrive dalla rotta generica', () => {
    const decision = evaluateSettingsWrite('ai.providerEgress', { kind: 'web' } as never);
    assert.equal(decision.allowed, false);
});

function preparedWith(content: (text: string) => Readonly<Record<string, unknown>>) {
    const job = createContentPreparation(emissionPlan([emissionUnit('Testo sintetico senza identificativi.')]), configuration, content);
    return job;
}

const REQUEST_KEYS = { prepared: true, provider: true, consentId: true, sessionRef: true, signal: true } as const satisfies Record<keyof ProviderEgressRequest, true>;

test('la richiesta al confine non ha campi per classe, funzione o schema: valgono quelli registrati dalla preparazione', async () => {
    freshDataDir();
    assert.deepEqual(Object.keys(REQUEST_KEYS), ['prepared', 'provider', 'consentId', 'sessionRef', 'signal']);
    const h = harness({ settings: enabled('anthropic') });
    const ready = await prepared();
    const disclosure = h.consents.disclose({ sessionRef: SESSION, functionId: 'dossier_step_entries', provider: 'anthropic', model: 'claude-opus-5-5',
        dataClass: 'synthetic_nonclinical', payloadSha256: ready.preview.payloadSha256, payloadBytes: ready.preview.payloadBytes });
    h.consents.grant(disclosure.consentId, disclosure.revision, SESSION);
    const smuggled = { prepared: ready, consentId: disclosure.consentId, sessionRef: SESSION, provider: 'anthropic' as const,
        dataClass: 'synthetic_nonclinical', functionId: 'dossier_step_entries', outputSchema: {} };
    assert.deepEqual(await h.boundary.send(smuggled), { kind: 'denied', code: 'controller_declaration_missing' });

    const job = preparedWith((text) => ({ input: text }));
    const core = await job.ready;
    const read = readPreparedContent(core);
    for (const prepared of [core, ready.handle, { handle: core }, { ...ready, handle: core }]) {
        assert.deepEqual(await h.boundary.send({ prepared, consentId: disclosure.consentId, sessionRef: SESSION, provider: 'anthropic' }),
            { kind: 'denied', code: 'preparation_invalid' });
    }
    assert.ok(read.payloadSha256);
    assert.equal(h.transport.calls.length, 0);
    await job.close(); await ready.close();
});

test('il confine nega il modello senza misura per i dati clinici prima di leggere l’evidenza o consumare la conferma', async () => {
    freshDataDir();
    qualifiedTable.rows = realQualifiedModels.QUALIFIED_PROVIDER_MODELS;
    try {
        const h = harness({ settings: enabled('openai', true), readiness: () => { throw new Error('redaction_evidence_denied'); } });
        const ready = await prepared();
        assert.equal(ready.dataClass, 'redacted_clinical');
        const disclosure = consent(h, ready, 'openai');
        assert.deepEqual(await run(h, ready, 'openai', disclosure.consentId), { kind: 'denied', code: 'model_unqualified' });
        assert.equal(h.transport.calls.length, 0);
        assert.equal(h.consents.claim(disclosure.consentId, { sessionRef: SESSION, functionId: 'dossier_step_entries', provider: 'openai', model: 'gpt-6.2-astra',
            dataClass: 'redacted_clinical', payloadSha256: ready.preview.payloadSha256, payloadBytes: ready.preview.payloadBytes }), `consent.${disclosure.consentId}`);
        await ready.close();
    } finally { qualifiedTable.rows = measuredRows; }
});

test('senza chiave API la richiesta non parte e il registro scrive un diniego con il motivo, mai un invio consentito', async () => {
    freshDataDir();
    for (const provider of ['openai', 'anthropic'] as const) {
        const h = harness({ settings: enabled(provider, true), env: {} });
        const ready = await prepared();
        assert.deepEqual(await run(h, ready, provider, consent(h, ready, provider).consentId), { kind: 'denied', code: 'credential_missing' });
        assert.equal(h.transport.calls.length, 0);
        await ready.close();
    }
    assert.deepEqual(auditRows().map((row) => [row.provider, row.status, row.reason]),
        [['openai', 'denied', 'credential_missing'], ['anthropic', 'denied', 'credential_missing']]);
});

test('testo, impostazioni ed evidenza devono restare gli stessi fino all’invio', async () => {
    freshDataDir();
    const closing = harness({ settings: enabled('anthropic', true), readiness: (request) => ({ ...qualifiedReadiness(request) }) });
    const closed = await prepared();
    const forClosed = consent(closing, closed, 'anthropic');
    const originalClaim = closing.consents.claim;
    const consents = { ...closing.consents, claim: (id: string, binding: Parameters<typeof originalClaim>[1]) => { const ref = originalClaim(id, binding); void closed.close(); return ref; } };
    const closingBoundary = createProviderEgressBoundary({ readSettings: async () => enabled('anthropic', true), readReadiness: qualifiedReadiness,
        appendAudit: (record) => appendProviderEgressAudit(record), consents, sources: { now: () => Date.now(), readEnv: (name: string) => ENV[name], fetch: closing.transport.fetch } });
    assert.deepEqual(await runDossierStepEntriesWithProvider(closed, { boundary: closingBoundary, provider: 'anthropic', consentId: forClosed.consentId, sessionRef: SESSION }),
        { kind: 'denied', code: 'payload_changed' });
    assert.equal(closing.transport.calls.length, 0);

    let reads = 0;
    const changing = harness({ readSettings: async () => (++reads === 1 ? enabled('anthropic', true) : applyProviderEgressSettingsChange(enabled('anthropic', true), { kind: 'withdraw_declaration' })) });
    const ready = await prepared();
    assert.deepEqual(await run(changing, ready, 'anthropic', consent(changing, ready, 'anthropic').consentId), { kind: 'denied', code: 'settings_changed' });
    assert.equal(changing.transport.calls.length, 0);

    const evidence = harness({ settings: enabled('anthropic', true), readiness: (request) => ({ ...qualifiedReadiness(request), assertUnchanged() { throw new Error('readiness_changed'); } }) });
    assert.deepEqual(await run(evidence, ready, 'anthropic', consent(evidence, ready, 'anthropic').consentId), { kind: 'denied', code: 'redaction_evidence_changed' });
    assert.equal(evidence.transport.calls.length, 0);

    const unreadable = harness({ readSettings: async () => { throw new Error('settings_unavailable'); } });
    assert.deepEqual(await run(unreadable, ready, 'anthropic', consent(unreadable, ready, 'anthropic').consentId), { kind: 'denied', code: 'settings_unavailable' });
    await ready.close();
});

test('con la chiave ma senza workspace Anthropic la configurazione incompleta è un diniego con il suo motivo, deciso prima di consentire', async () => {
    freshDataDir();
    for (const env of [{ ANTHROPIC_API_KEY: ENV.ANTHROPIC_API_KEY }, { ...ENV, MEDIFLOW_ANTHROPIC_WORKSPACE_ID: 'wrkspc_x' }, { ...ENV, MEDIFLOW_ANTHROPIC_KEY_SCOPE: 'org' }] as Record<string, string>[]) {
        const incomplete = harness({ settings: enabled('anthropic', true), env });
        const ready = await prepared();
        assert.deepEqual(await run(incomplete, ready, 'anthropic', consent(incomplete, ready, 'anthropic').consentId), { kind: 'denied', code: 'configuration_incomplete' });
        assert.equal(incomplete.transport.calls.length, 0);
        await ready.close();
    }
    assert.deepEqual(auditRows().map((row) => [row.provider, row.status, row.reason]), Array(3).fill(['anthropic', 'denied', 'configuration_incomplete']));
});

test('un fallimento dopo la rete dice che la richiesta è partita', async () => {
    freshDataDir();
    const ready = await prepared();

    const broken = harness({ settings: enabled('anthropic', true), fetch: async () => { throw new Error('network_down'); } });
    const sent = await run(broken, ready, 'anthropic', consent(broken, ready, 'anthropic').consentId);
    assert.equal(sent.kind, 'provider_failed');
    assert.equal((sent as Extract<typeof sent, { kind: 'provider_failed' }>).sent, true);
    assert.equal(broken.transport.calls.length, 1);
    await ready.close();
});

test('nella risposta un nome in chiaro in un campo semplice o un segnaposto in un campo non ammesso fanno scartare la risposta', async () => {
    freshDataDir();
    const replies: ProviderReply[] = [
        (input) => { const value = JSON.parse(modelOutputFrom(input)); value.abstention = FICTIONAL_NAME; return JSON.stringify(value); },
        (input) => { const value = JSON.parse(modelOutputFrom(input)); value.entries[0].steps = [value.documentDate]; return JSON.stringify(value); },
    ];
    for (const reply of replies) {
        const h = harness({ settings: enabled('anthropic', true), reply });
        const ready = await prepared();
        assert.equal((await run(h, ready, 'anthropic', consent(h, ready, 'anthropic').consentId)).kind, 'response_discarded');
        await ready.close();
    }
});

test('la classe dei dati la decide la preparazione: copie, oggetti ricostruiti o con un campo cambiato non escono e non arrivano a nessun’altra decisione', async () => {
    for (const provider of ['anthropic', 'openai'] as const) {
        freshDataDir();
        const h = harness({ settings: enabled(provider) });
        const ready = await prepared();
        assert.equal(ready.dataClass, 'redacted_clinical');
        const synthetic = await prepared(syntheticSource());
        const forgeries: unknown[] = [
            { ...ready, dataClass: 'synthetic_nonclinical' },
            Object.freeze({ ...ready, dataClass: 'synthetic_nonclinical' }),
            Object.create(ready, { dataClass: { value: 'synthetic_nonclinical', enumerable: true } }),
            { ...synthetic, handle: ready.handle, preview: ready.preview, source: ready.source, request: ready.request },
            new Proxy(ready, { get: (target, key) => key === 'dataClass' ? 'synthetic_nonclinical' : Reflect.get(target, key) }),
            JSON.parse(JSON.stringify({ ...ready, dataClass: 'synthetic_nonclinical' })),
        ];
        for (const forged of forgeries) {
            const model = provider === 'openai' ? 'gpt-6.2-astra' : 'claude-opus-5-5';
            const disclosure = h.consents.disclose({ sessionRef: SESSION, functionId: 'dossier_step_entries', provider, model,
                dataClass: 'synthetic_nonclinical', payloadSha256: ready.preview.payloadSha256, payloadBytes: ready.preview.payloadBytes });
            h.consents.grant(disclosure.consentId, disclosure.revision, SESSION);
            assert.deepEqual(await run(h, forged as typeof ready, provider, disclosure.consentId), { kind: 'denied', code: 'preparation_invalid' });
        }
        assert.equal(h.transport.calls.length, 0);
        assert.deepEqual(auditRows(), []);
        await ready.close(); await synthetic.close();
    }
});

test('una sorgente che si presenta diversa a letture diverse non cambia la classe: toJSON, Proxy o getter', async () => {
    freshDataDir();
    const fixture = fixtureStepMap('referto-endocrinologia') as Extract<ReturnType<typeof fixtureStepMap>, { kind: 'paged' }>;
    const clinical = clinicalSource().map as typeof fixture;
    const sha = fixture.sourceSha256;
    const disguised = [{ ...clinical, toJSON: () => fixture },
        new Proxy(clinical, { get: (target, key, receiver) => key === 'toJSON' ? () => fixture : Reflect.get(target, key, receiver) })];
    for (const map of disguised) {
        assert.deepEqual(await prepareDossierStepEntriesForProvider({ map, currentSourceSha256: sha }, { configuration }), { kind: 'abstained', reason: 'preparation_failed' });
    }
    let reads = 0;
    const shifting = { ...fixture };
    Object.defineProperty(shifting, 'pages', { enumerable: true, get: () => (++reads === 1 ? clinical.pages : fixture.pages) });
    const h = harness({ settings: enabled('anthropic') });
    const ready = await prepared({ ...syntheticSource(), map: shifting });
    assert.equal(ready.dataClass, 'redacted_clinical');
    assert.match(ready.preview.text, /\[\[MF_P/u);
    assert.deepEqual(await run(h, ready, 'anthropic', consent(h, ready, 'anthropic').consentId), { kind: 'denied', code: 'controller_declaration_missing' });
    assert.equal(h.transport.calls.length, 0);
    await ready.close();
});

test('la classe si decide su tutto ciò che esce: un tipo di documento o una data verificata diversi dalla prova rendono clinico anche un documento di prova', async () => {
    for (const provider of ['anthropic', 'openai'] as const) {
        for (const extra of [
            { documentType: `Diabete tipo 2 di ${FICTIONAL_NAME}, HbA1c 9,1%, metformina 1000 mg x2, nefropatia` },
            { verifiedDocumentDate: '2026-02-08' },
            { documentType: null },
            { verifiedDocumentDate: '1948-03-17' },
        ]) {
            freshDataDir();
            const h = harness({ settings: enabled(provider) });
            const ready = await prepared({ ...syntheticSource(), ...extra });
            assert.equal(ready.dataClass, 'redacted_clinical', JSON.stringify(extra));
            assert.doesNotMatch(ready.preview.text, /Bea Riva|\bRiva\b|2026-02-08|1948-03-17/u);
            assert.deepEqual(await run(h, ready, provider, consent(h, ready, provider).consentId), { kind: 'denied', code: 'controller_declaration_missing' });
            assert.equal(h.transport.calls.length, 0);
            await ready.close();
        }
        const exact = await prepared(syntheticSource());
        assert.equal(exact.dataClass, 'synthetic_nonclinical');
        await exact.close();
    }
});

test('la data verificata esce come scostamento relativo, mai in chiaro, e torna nella sua forma', async () => {
    freshDataDir();
    const ready = await prepared({ ...clinicalSource(), verifiedDocumentDate: '2026-02-08' });
    assert.match(ready.preview.text, /Data del documento verificata: \[\[MF_GG[+-][0-9]+_[a-z2-7]{8}\]\]\./u);
    assert.doesNotMatch(ready.preview.text, /2026-02-08|08\/02\/2026/u);
    const placeholder = ready.preview.text.match(/verificata: (\[\[MF_GG[^\]]+\]\])/u)![1];
    assert.equal(readPreparedContent(ready.handle).restoreText(placeholder), '2026-02-08');
    await ready.close();
});
