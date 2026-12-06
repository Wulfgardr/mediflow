import assert from 'node:assert/strict';
import test from 'node:test';
import * as consentModule from './provider-egress-consent.ts';
import * as settingsModule from './provider-egress-settings.ts';
import * as syntheticDocuments from './synthetic-step-documents.ts';
import * as qualifiedModels from '../ai-providers/v2/provider-qualified-models.ts';
import { loadModuleWith, testApiFailure, TestNextResponse } from './route-module.test-support.ts';

type Route = { POST(request: Request): Promise<Response> };
type Session = { id: string; userId: string };
const OWNER: Session = { id: 'sessione-a', userId: 'utente-a' };

function dossierRoute(options: { redaction?: boolean } = {}) {
    let now = 0;
    let session: Session = OWNER;
    const audits: unknown[][] = [], runs: Record<string, unknown>[] = [], sources: unknown[] = [];
    const consents = consentModule.createProviderEgressConsentRegistry(() => now, () => 1_000_000 + now);
    type Proof = { ref: string };
    const route = loadModuleWith<Route>('app/api/settings/ai/provider-egress/dossier-step-entries/route.ts', {
        'next/server': { NextResponse: TestNextResponse },
        '@/lib/api-error-response': { apiFailure: testApiFailure },
        '@/lib/ai-provider-egress/provider-egress-host': {
            discloseProviderEgress: (proof: Proof, terms: Omit<consentModule.ProviderEgressConsentBinding, 'sessionRef'>) => consents.disclose({ ...terms, sessionRef: proof.ref }),
            sendConfirmedProviderEgress: async (proof: Proof, request: Record<string, unknown> & { consentId: string; revision: string }) => {
                consents.grant(request.consentId, request.revision, proof.ref);
                runs.push({ ...request, sessionRef: proof.ref });
                return { kind: 'denied', code: 'credential_missing' };
            },
            withdrawProviderEgress: (consentId: string) => consents.withdraw(consentId),
            providerEgressRedactionConfiguration: () => { if (options.redaction === false) throw new Error('redaction_installation_missing'); return { kind: 'synthetic' }; } },
        '@/lib/ai-provider-egress/provider-egress-http': {
            auditProviderEgress: async (...args: unknown[]) => { audits.push(args.slice(2)); },
            guardProviderEgressMutation: async (request: Request) => ({ session, proof: { ref: `ref-${session.id}` }, body: await request.json() }),
            noStore: (value: unknown, status = 200) => TestNextResponse.json(value, { status }),
            PROVIDER_EGRESS_FAILURE: 'Operazione non disponibile.', sessionRef: (value: Session) => `ref-${value.id}`,
        },
        '@/lib/ai-provider-egress/provider-egress-consent': consentModule,
        '@/lib/ai-provider-egress/provider-egress-settings': settingsModule,
        '@/lib/ai-provider-egress/synthetic-step-documents': syntheticDocuments,
        '@/lib/ai-providers/fabric/dossier-step-entries-provider-operation': {
            prepareDossierStepEntriesForProvider: async (source: unknown) => { sources.push(source); return { kind: 'prepared', dataClass: 'synthetic_nonclinical',
                preview: { text: 'anteprima sintetica', payloadSha256: 'a'.repeat(64), payloadBytes: 19 }, close: async () => undefined }; },
        },
        '@/lib/ai-providers/v2/provider-qualified-models': qualifiedModels,
    });
    const post = async (body: Record<string, unknown>) => {
        const response = await route.POST(new Request('http://127.0.0.1:3100/api/settings/ai/provider-egress/dossier-step-entries', { method: 'POST', body: JSON.stringify(body) }));
        return { status: response.status, body: await response.json() as Record<string, unknown> };
    };
    return { post, audits, runs, sources, at: (value: number) => { now = value; }, as: (value: Session) => { session = value; } };
}

test('la rotta prepara solo i tre documenti sintetici registrati e usa il loro testo, mai quello della richiesta', async () => {
    const r = dossierRoute();
    for (const document of ['documento-paziente', '', 'constructor', '__proto__']) {
        assert.equal((await r.post({ action: 'prepare', provider: 'anthropic', document })).status, 400, document);
    }
    assert.equal(r.sources.length, 0);
    const ready = await r.post({ action: 'prepare', provider: 'anthropic', document: 'referto-endocrinologia', text: 'Bea Riva', map: {} });
    assert.equal(ready.status, 200);
    assert.deepEqual(r.sources, [syntheticDocuments.syntheticStepSource('referto-endocrinologia')]);
});

test('senza pseudonimizzazione locale la rotta lo dice e registra il diniego', async () => {
    const r = dossierRoute({ redaction: false });
    const response = await r.post({ action: 'prepare', provider: 'openai', document: 'referto-endocrinologia' });
    assert.deepEqual([response.status, response.body.code, response.body.error], [409, 'redaction_unavailable', 'La pseudonimizzazione locale non è installata su questo Mac.']);
    assert.deepEqual(r.audits, [['denied', 'redaction_unavailable', ['dossier_step_entries', 'provider_openai']]]);
});

test('la conferma vale solo dalla sessione dell’anteprima, e una sessione diversa non annulla l’anteprima', async () => {
    const r = dossierRoute();
    const disclosure = (await r.post({ action: 'prepare', provider: 'anthropic', document: 'referto-endocrinologia' })).body;
    r.as({ id: 'sessione-b', userId: 'utente-b' });
    const foreign = await r.post({ action: 'confirm', consentId: disclosure.consentId, revision: disclosure.revision });
    assert.deepEqual([foreign.status, foreign.body.code], [409, 'consent_missing']);
    assert.equal(r.runs.length, 0);
    r.as(OWNER);
    const confirmed = await r.post({ action: 'confirm', consentId: disclosure.consentId, revision: disclosure.revision });
    assert.equal(confirmed.status, 200);
    assert.deepEqual(confirmed.body, { schemaVersion: 'mediflow.provider-egress-result.v1', outcome: 'denied', code: 'credential_missing' });
    assert.equal(r.runs.length, 1);
    assert.equal(r.runs[0].sessionRef, 'ref-sessione-a');
    assert.deepEqual(r.audits.at(-1), ['denied', 'credential_missing', ['dossier_step_entries', 'provider_anthropic', 'synthetic_nonclinical']]);
});

test('il codice di un rifiuto alla conferma corrisponde alla causa', async () => {
    const r = dossierRoute();
    const first = (await r.post({ action: 'prepare', provider: 'anthropic', document: 'referto-endocrinologia' })).body;
    const mismatch = await r.post({ action: 'confirm', consentId: first.consentId, revision: 'revisione-diversa' });
    assert.deepEqual([mismatch.status, mismatch.body.code, mismatch.body.error], [409, 'consent_mismatch', 'La conferma non corrisponde all’anteprima mostrata: preparane una nuova.']);
    const second = (await r.post({ action: 'prepare', provider: 'anthropic', document: 'referto-endocrinologia' })).body;
    r.at(consentModule.PROVIDER_EGRESS_CONSENT_MAX_MS);
    const expired = await r.post({ action: 'confirm', consentId: second.consentId, revision: second.revision });
    assert.deepEqual([expired.status, expired.body.code], [409, 'consent_expired']);
    assert.equal(r.runs.length, 0);
    assert.deepEqual(r.audits.map((entry) => entry[1]), ['consent_mismatch', 'consent_expired']);
});

const REMEMBERED = settingsModule.unconfirmedProviderEgressSettings(settingsModule.applyProviderEgressSettingsChange(
    settingsModule.defaultProviderEgressSettings(), { kind: 'function', functionId: 'dossier_step_entries', provider: 'anthropic', enabled: true }));
type SettingsRoute = { GET(): Promise<Response>; PUT(request: Request): Promise<Response> };
function settingsRoute(write: (revision: string, change: unknown, actor: unknown) => Promise<settingsModule.ProviderEgressSettings>) {
    const audits: unknown[][] = [];
    const route = loadModuleWith<SettingsRoute>('app/api/settings/ai/provider-egress/route.ts', {
        'next/server': { NextResponse: TestNextResponse },
        '@/lib/api-error-response': { apiFailure: testApiFailure },
        '@/lib/ai-provider-egress/provider-egress-host': { providerCredentialConfigured: () => false },
        '@/lib/ai-provider-egress/provider-egress-http': {
            auditProviderEgress: async (...args: unknown[]) => { audits.push(args.slice(2)); },
            guardProviderEgressMutation: async (request: Request) => ({ session: OWNER, body: await request.json() }),
            noStore: (value: unknown, status = 200) => TestNextResponse.json(value, { status }), PROVIDER_EGRESS_FAILURE: 'Operazione non disponibile.',
        },
        '@/lib/ai-provider-egress/provider-egress-settings': settingsModule,
        '@/lib/ai-provider-egress/provider-egress-settings-store': { readProviderEgressSettings: async () => REMEMBERED,
            writeProviderEgressSettings: write },
        '@/lib/ai-providers/v2/provider-qualified-models': qualifiedModels,
        '@/lib/security/server-auth': { requireSession: async () => OWNER, unauthorizedResponse: () => testApiFailure('unauthorized', 'x', 401) },
    });
    const put = async (body: Record<string, unknown>) => {
        const response = await route.PUT(new Request('http://127.0.0.1:3100/api/settings/ai/provider-egress', { method: 'PUT', body: JSON.stringify(body) }));
        return { status: response.status, body: await response.json() as Record<string, unknown> };
    };
    return { route, put, audits };
}

test('le impostazioni si scrivono solo con la revisione letta, e un conflitto è registrato come diniego', async () => {
    const writes: unknown[][] = [];
    const ok = settingsRoute(async (revision, change, actor) => { writes.push([revision, change, actor]);
        return settingsModule.applyProviderEgressSettingsChange(REMEMBERED, change as settingsModule.ProviderEgressSettingsChange); });
    const change = { kind: 'function', functionId: 'dossier_step_entries', provider: 'openai', enabled: true };
    assert.equal((await ok.put(change)).status, 400);
    assert.equal(writes.length, 0);
    const written = await ok.put({ ...change, expectedRevision: 'sha256_letta' });
    assert.equal(written.status, 200);
    assert.equal(writes[0][0], 'sha256_letta');
    assert.equal((writes[0][2] as { session: Session }).session, OWNER);

    const reconfirm = await ok.put({ kind: 'reconfirm', revision: REMEMBERED.pending!.revision, expectedRevision: 'sha256_letta' });
    assert.equal(reconfirm.status, 200);
    assert.deepEqual(writes[1][1], { kind: 'reconfirm', revision: REMEMBERED.pending!.revision });
    assert.equal((await ok.put({ kind: 'reconfirm', expectedRevision: 'sha256_letta' })).status, 400);

    const conflict = settingsRoute(async () => { throw new settingsModule.ProviderEgressSettingsError('revision_conflict'); });
    const refused = await conflict.put({ ...change, expectedRevision: 'sha256_vecchia' });
    assert.deepEqual([refused.status, refused.body.code], [409, 'revision_conflict']);
    assert.deepEqual(conflict.audits, [['denied', 'revision_conflict', ['dossier_step_entries', 'provider_openai', 'enabled'], 'ai.provider_egress.settings_changed']]);
});

test('lo stato dice da dove vengono le impostazioni e che oggi escono solo documenti di prova', async () => {
    const { route } = settingsRoute(async () => { throw new Error('non usata'); });
    const status = await (await route.GET()).json() as { origin: string; pending: { revision: string; providers: string[] } | null;
        functions: { documents: string; providers: { patientDocuments: boolean; enabled: boolean }[] }[] };
    assert.equal(status.origin, 'to_reconfirm');
    assert.deepEqual(status.pending, { revision: REMEMBERED.pending?.revision, controllerDeclaration: null, providers: ['anthropic'] });
    assert.equal(status.functions[0].documents, 'synthetic_only');
    assert.deepEqual(status.functions[0].providers.map((item) => [item.enabled, item.patientDocuments]), [[false, false], [false, false]]);
});
