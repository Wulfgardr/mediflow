import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { mockOrdinaryModule } from '../chatgpt-execution/ordinary-module.test-support.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-provider-egress-authority-'));
const previous = process.env.MEDIFLOW_DATA_DIR;
const data = path.join(root, 'data');
fs.mkdirSync(data);
fs.writeFileSync(path.join(data, 'SYNTHETIC_ONLY'), 'Archivio sintetico per l’autorità delle impostazioni dei provider esterni\n');
process.env.MEDIFLOW_DATA_DIR = data;

mockOrdinaryModule(import.meta.url, '../gliner-redaction-runner', { namedExports: {
    readGlinerRuntimeObservation: () => null,
    createGlinerRedactionRunner: () => ({ async extract() { return []; }, async close() {} }),
} });

const { openDbServer } = await import('../db-server.ts');
const { bindSessionToArchive, currentArchiveGeneration } = await import('../security/archive-session-generation.ts');
const { readProviderEgressSettings, writeProviderEgressSettings } = await import('./provider-egress-settings-store.ts');
const { PROVIDER_EGRESS_SETTINGS_KEY, PROVIDER_EGRESS_SETTINGS_SCHEMA, PROVIDER_EGRESS_SETTINGS_EVENT } = await import('./provider-egress-settings.ts');
const { createProviderEgressBoundary } = await import('./provider-egress-boundary.ts');
const { createProviderEgressConsentRegistry } = await import('./provider-egress-consent.ts');
const { appendProviderEgressAudit } = await import('../ai-egress-audit.ts');
const { prepareDossierStepEntriesForProvider, runDossierStepEntriesWithProvider } = await import('../ai-providers/fabric/dossier-step-entries-provider-operation.ts');
const { fixtureStepMap } = await import('../domain/documents/fixtures/dossier-step-entries-fixture.ts');

for (const name of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'MEDIFLOW_ANTHROPIC_KEY_SCOPE', 'MEDIFLOW_ANTHROPIC_WORKSPACE_ID']) delete process.env[name];
after(() => {
    if (previous === undefined) delete process.env.MEDIFLOW_DATA_DIR; else process.env.MEDIFLOW_DATA_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
});

const ACTOR = '11111111-1111-4111-8111-111111111111';
const session = { id: 'sessione-sintetica-autorita', userId: ACTOR, role: 'admin', authChannel: 'web', expiresAt: Date.now() + 3_600_000 };
const actor = () => ({ request: new Request('http://127.0.0.1/api/settings/ai/provider-egress', { method: 'PUT' }), session: session as never });
const ENV: Record<string, string> = { ANTHROPIC_API_KEY: 'sk-ant-api03-SYNTHETIC_SENTINEL_KEY_0123456789',
    OPENAI_API_KEY: 'sk-proj-SYNTHETIC_OPENAI_SENTINEL_0123456789', MEDIFLOW_ANTHROPIC_KEY_SCOPE: 'workspace_scoped',
    MEDIFLOW_ANTHROPIC_WORKSPACE_ID: 'wrkspc_SyntheticWorkspace0123456789' };
const MODELS = { openai: 'gpt-6.2-astra', anthropic: 'claude-opus-5-5' } as const;
const SESSION_REF = 'sessione_sintetica';
const BOTH_ON = { dossier_step_entries: { openai: true, anthropic: true } };
const OFF = { dossier_step_entries: { openai: false, anthropic: false } };
const INVENTED = { legalBasis: 'Inventata', processorAgreement: 'Inventato', retention: 'Inventata', declaredAt: '2026-12-06T10:00:00.000Z' };

openDbServer();
bindSessionToArchive(session, currentArchiveGeneration());

function sending() {
    const calls: string[] = [];
    const consents = createProviderEgressConsentRegistry();
    const boundary = createProviderEgressBoundary({
        readSettings: readProviderEgressSettings,
        readReadiness: () => ({ evidenceDigest: 'e'.repeat(64), assertUnchanged() {} }),
        appendAudit: (record) => appendProviderEgressAudit(record),
        consents,
        sources: { now: () => Date.now(), readEnv: (name: string) => ENV[name],
            fetch: async (url: string) => { calls.push(url); return new Response('{}', { status: 500 }); } },
    });
    return {
        calls,
        async send(provider: 'openai' | 'anthropic') {
            const map = fixtureStepMap('referto-endocrinologia');
            const ready = await prepareDossierStepEntriesForProvider({ map, currentSourceSha256: map.sourceSha256 },
                { configuration: { pythonExecutable: '/synthetic/python', workerPath: '/synthetic/worker', modelDirectory: '/synthetic/model' } });
            assert.equal(ready.kind, 'prepared');
            const prepared = ready as Extract<typeof ready, { kind: 'prepared' }>;
            try {
                const disclosure = consents.disclose({ sessionRef: SESSION_REF, functionId: 'dossier_step_entries', provider, model: MODELS[provider],
                    dataClass: prepared.dataClass, payloadSha256: prepared.preview.payloadSha256, payloadBytes: prepared.preview.payloadBytes });
                consents.grant(disclosure.consentId, disclosure.revision, SESSION_REF);
                return await runDossierStepEntriesWithProvider(prepared, { boundary, provider, consentId: disclosure.consentId, sessionRef: SESSION_REF });
            } finally { await prepared.close(); }
        },
    };
}

function writeFromOutside(content: Readonly<Record<string, unknown>>, extra: Readonly<Record<string, unknown>> = {}) {
    const outside = new Database(path.join(data, 'medical.db'));
    try {
        const revision = `sha256_${createHash('sha256').update(JSON.stringify(content)).digest('hex')}`;
        outside.prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
            .run(PROVIDER_EGRESS_SETTINGS_KEY, JSON.stringify({ ...content, ...extra }));
        outside.prepare(`INSERT INTO audit_events(event_id, event_type, occurred_at, outcome, actor_type, actor_ref, subject_type, source_surface, redacted_metadata)
            VALUES (?, ?, ?, 'success', 'user', ?, 'settings', 'web', ?)`).run(randomUUID(), PROVIDER_EGRESS_SETTINGS_EVENT, Math.floor(Date.now() / 1000), ACTOR,
            JSON.stringify({ reasonCode: 'settings_updated', flags: [revision] }));
    } finally { outside.close(); }
}
const generation = () => (new Database(path.join(data, 'medical.db'), { readonly: true })).prepare('SELECT generation FROM archive_generation WHERE id = 1').pluck().get() as string;

async function assertNothingLeaves(label: string) {
    const read = await readProviderEgressSettings();
    assert.deepEqual(read.functions, OFF, label);
    assert.equal(read.controllerDeclaration, null, label);
    const egress = sending();
    for (const provider of ['openai', 'anthropic'] as const) {
        const outcome = await egress.send(provider);
        assert.deepEqual(outcome, { kind: 'denied', code: 'function_disabled' }, `${label}: ${provider}`);
    }
    assert.equal(egress.calls.length, 0, label);
    return read;
}

test('dopo un riavvio la riga autentica dell’avvio precedente vale come spenta finché il medico non la riconferma', async () => {
    const script = path.join(root, 'avvio-precedente.mjs');
    fs.writeFileSync(script, `
const { bindSessionToArchive, currentArchiveGeneration } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'lib/security/archive-session-generation.ts')).href)});
const { openDbServer } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'lib/db-server.ts')).href)});
const store = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'lib/ai-provider-egress/provider-egress-settings-store.ts')).href)});
openDbServer();
const session = ${JSON.stringify({ ...session, id: 'sessione-avvio-precedente' })};
bindSessionToArchive(session, currentArchiveGeneration());
const actor = () => ({ request: new Request('http://127.0.0.1/api/settings/ai/provider-egress', { method: 'PUT' }), session });
let settings = await store.readProviderEgressSettings();
for (const provider of ['openai', 'anthropic']) settings = await store.writeProviderEgressSettings(settings.revision, { kind: 'function', functionId: 'dossier_step_entries', provider, enabled: true }, actor());
settings = await store.writeProviderEgressSettings(settings.revision, { kind: 'declare', legalBasis: 'Base dell’avvio precedente', processorAgreement: 'Accordo dell’avvio precedente', retention: 'Ritenzione dell’avvio precedente', declaredAt: '2026-12-06T09:00:00.000Z' }, actor());
process.stdout.write(JSON.stringify({ functions: (await store.readProviderEgressSettings()).functions }));
`);
    const previousBoot = spawnSync(process.execPath, [path.join(ROOT, 'scripts/run-strip-types.mjs'), script],
        { cwd: ROOT, env: { ...process.env, MEDIFLOW_DATA_DIR: data }, encoding: 'utf8' });
    assert.equal(previousBoot.status, 0, previousBoot.stderr);
    assert.deepEqual(JSON.parse(previousBoot.stdout).functions, BOTH_ON, 'nell’avvio precedente la funzione era accesa');

    const read = await assertNothingLeaves('riga dell’avvio precedente');
    assert.equal(read.origin, 'to_reconfirm');
    assert.deepEqual(read.pending?.functions, BOTH_ON);
    assert.equal(read.pending?.controllerDeclaration?.legalBasis, 'Base dell’avvio precedente');

    const confirmed = await writeProviderEgressSettings(read.revision, { kind: 'reconfirm', revision: read.pending!.revision }, actor());
    assert.equal(confirmed.origin, 'confirmed');
    assert.deepEqual(confirmed.functions, BOTH_ON);
    const egress = sending();
    await egress.send('anthropic');
    assert.equal(egress.calls.length, 1, 'dopo la riconferma la richiesta passa il confine');
});

test('una riga accesa con dichiarazione inventata e un evento di audit coerente, scritti ad applicazione aperta, non fanno partire nulla', async () => {
    for (const variant of [{}, { attestation: { archiveGeneration: generation() } }]) {
        writeFromOutside({ schema: PROVIDER_EGRESS_SETTINGS_SCHEMA, functions: BOTH_ON, controllerDeclaration: INVENTED }, variant);
        await assertNothingLeaves(JSON.stringify(variant));
    }
});

test('la riga scritta a mano non diventa valida copiando il contenuto di un’attestazione precedente o di un altro provider', async () => {
    let settings = await readProviderEgressSettings();
    settings = await writeProviderEgressSettings(settings.revision, { kind: 'function', functionId: 'dossier_step_entries', provider: 'openai', enabled: true }, actor());
    const openaiOnly = { schema: settings.schema, functions: settings.functions, controllerDeclaration: settings.controllerDeclaration };
    settings = await writeProviderEgressSettings(settings.revision, { kind: 'function', functionId: 'dossier_step_entries', provider: 'openai', enabled: false }, actor());
    assert.deepEqual(settings.functions, OFF);
    for (const content of [openaiOnly, { ...openaiOnly, functions: { dossier_step_entries: { openai: false, anthropic: true } } }]) {
        for (const variant of [{}, { attestation: { archiveGeneration: generation() } }]) {
            writeFromOutside(content, variant);
            await assertNothingLeaves(JSON.stringify(content.functions));
        }
    }
});
