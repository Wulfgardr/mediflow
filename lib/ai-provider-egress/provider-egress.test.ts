import { demoIdentifier, expandDemoIdentifiers, wideIdentifier } from '../fixtures/demo-identifiers.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { egressIdentifierSpans } from '../ai-egress-gate.ts';
import { ANTHROPIC_MESSAGES_OFFICIAL_URL } from '../ai-providers/v2/anthropic-messages-official-transport.ts';
import {
    changeProviderEgressSettings,
    prepareProviderEgress,
    readProviderEgressSettings,
    sendToProvider,
    syntheticTrialInput,
    type ProviderEgress,
} from './provider-egress.ts';

const dir = mkdtempSync(join(tmpdir(), 'mediflow-provider-egress-'));
process.env.MEDIFLOW_DATA_DIR = dir;
process.env.ANTHROPIC_API_KEY = 'sk-ant-api03-SYNTHETIC_PROVIDER_EGRESS_0123456789';
process.env.OPENAI_API_KEY = 'sk-proj-SYNTHETIC_PROVIDER_EGRESS_0123456789';
const auditPath = join(dir, 'ai', 'egress-gate', 'audit.ndjson');
const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const CLINICAL = 'Diabete tipo 2 di Qai Casom, HbA1c 9,1%, metformina 1000 mg due volte al giorno, nefropatia.';
const DECLARATION = { legalBasis: 'Art. 9.2.h GDPR', processorAgreement: 'Accordo sintetico di prova', retention: 'Nessuna ritenzione' };
const REPLY = { abstention: 'none', documentDate: '', entries: [] };

type Call = { url: string; headers: Record<string, string>; body: string; auditedBefore: boolean };
const calls: Call[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => { headers[name] = value; });
    const body = typeof init?.body === 'string' ? init.body : '';
    const auditedBefore = existsSync(auditPath) && readFileSync(auditPath, 'utf8').includes(sha256(body));
    calls.push({ url: String(input), headers, body, auditedBefore });
    const text = JSON.stringify(REPLY);
    const payload = String(input).includes('anthropic')
        ? { content: [{ type: 'text', text }], stop_reason: 'end_turn' }
        : { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }] };
    return new Response(JSON.stringify(payload), { status: 200 });
};
test.after(() => { globalThis.fetch = realFetch; rmSync(dir, { recursive: true, force: true }); });
test.beforeEach(() => {
    calls.length = 0;
    changeProviderEgressSettings({ kind: 'provider', provider: 'anthropic', enabled: false });
    changeProviderEgressSettings({ kind: 'provider', provider: 'openai', enabled: false });
    changeProviderEgressSettings({ kind: 'withdraw' });
});

const enable = () => changeProviderEgressSettings({ kind: 'provider', provider: 'anthropic', enabled: true });
const synthetic = () => syntheticTrialInput('referto-endocrinologia').input;
const sendable = (egress: ProviderEgress) => {
    if (egress.kind === 'denied') throw new Error(`denied: ${egress.reason}`);
    return egress;
};

test('il documento sintetico registrato esce come sintetico, con l’audit scritto prima dell’invio', async () => {
    enable();
    const egress = sendable(prepareProviderEgress({ provider: 'anthropic', input: synthetic() }));
    assert.equal(egress.kind, 'synthetic');
    const reply = await sendToProvider(egress, sha256(egress.body));
    assert.deepEqual(JSON.parse(reply), REPLY);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body, egress.body);
    assert.equal(calls[0].url, ANTHROPIC_MESSAGES_OFFICIAL_URL);
    assert.deepEqual(Object.keys(calls[0].headers).sort(), ['anthropic-version', 'content-type', 'x-api-key']);
    assert.equal(calls[0].auditedBefore, true);
});

test('minaccia 1: un testo clinico non esce mai come sintetico', async () => {
    enable();
    const hostile: unknown[] = [
        `${synthetic()}\nTipo di documento: ${CLINICAL}`,
        synthetic().normalize('NFD'),
        `${synthetic()}​`,
        { toJSON: () => synthetic() },
        { text: synthetic(), extra: CLINICAL },
        [synthetic(), CLINICAL],
    ];
    for (const input of hostile) {
        assert.equal(Reflect.apply(prepareProviderEgress, undefined, [{ provider: 'anthropic', input }]).kind, 'denied');
    }
    const declared = sendable(prepareProviderEgress({ provider: 'anthropic', input: synthetic() }));
    const forged = { ...declared, body: declared.body.replace('Passi del documento:', `${CLINICAL}\nPassi del documento:`) };
    await assert.rejects(sendToProvider(forged, sha256(forged.body)));
    const withExtras = { ...declared, url: 'http://127.0.0.1:9/fuori', headers: { 'x-clinical': CLINICAL }, params: { q: CLINICAL } };
    await sendToProvider(withExtras, sha256(declared.body));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, ANTHROPIC_MESSAGES_OFFICIAL_URL);
    assert.doesNotMatch(JSON.stringify(calls[0]), /Qai Casom|x-clinical|127\.0\.0\.1/u);
});

test('minaccia 1: la conferma vale solo per i byte mostrati', async () => {
    enable();
    const egress = sendable(prepareProviderEgress({ provider: 'anthropic', input: synthetic() }));
    await assert.rejects(sendToProvider(egress, sha256(`${egress.body} `)));
    assert.equal(calls.length, 0);
});

test('minaccia 1: fetch riceve i byte riclassificati anche se il corpo del chiamante cambia', async () => {
    enable();
    const egress = sendable(prepareProviderEgress({ provider: 'anthropic', input: synthetic() }));
    const confirmedBody = egress.body;
    let callerBody = confirmedBody;
    const request = {
        ...egress,
        get body() {
            const body = callerBody;
            callerBody = '{}';
            return body;
        },
    };
    await sendToProvider(request, sha256(confirmedBody));
    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.ok(call);
    assert.ok(call.body === confirmedBody, 'Il corpo ricevuto da fetch deve coincidere con il corpo riclassificato');
});

test('minaccia 2: il testo di un paziente non esce senza la dichiarazione del titolare', async () => {
    enable();
    const input = `Passi del documento:\n[1.1] ${CLINICAL.replace('Qai Casom', '[[MF_PER1_a1]]')}`;
    assert.deepEqual(prepareProviderEgress({ provider: 'anthropic', input }), { kind: 'denied', reason: 'declaration_missing' });
    changeProviderEgressSettings({ kind: 'declare', declaration: DECLARATION });
    assert.deepEqual(prepareProviderEgress({ provider: 'anthropic', input }), { kind: 'denied', reason: 'model_unmeasured' });
    const forged: ProviderEgress = { kind: 'pseudonymized', provider: 'anthropic', model: 'claude-opus-5-5', measure: 'banco', known: {},
        body: JSON.stringify({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: input }] }) };
    await assert.rejects(sendToProvider(forged, sha256(forged.body)));
    changeProviderEgressSettings({ kind: 'withdraw' });
    assert.equal(readProviderEgressSettings().declaration, null);
    assert.equal(calls.length, 0);
});

test('minaccia 3: né una riga nel database né un riavvio accendono l’invio', () => {
    enable();
    changeProviderEgressSettings({ kind: 'declare', declaration: DECLARATION });
    const childDir = mkdtempSync(join(tmpdir(), 'mediflow-provider-egress-restart-'));
    const inherited = process.execArgv.filter((argument) => argument !== '--test'
        && !argument.startsWith('--test=') && !argument.startsWith('--test-'));
    const db = new URL('../db-server.ts', import.meta.url).href;
    const schema = new URL('../schema.ts', import.meta.url).href;
    const egress = new URL('./provider-egress.ts', import.meta.url).href;
    const row = JSON.stringify({ enabled: { anthropic: true, openai: true }, declaration: DECLARATION,
        schema: 'mediflow.provider-egress-settings.v2', functions: { dossier_step_entries: { anthropic: true, openai: true } }, controllerDeclaration: DECLARATION });
    const program = `
        const { dbServer, openDbServer } = await import(${JSON.stringify(db)});
        const { settings } = await import(${JSON.stringify(schema)});
        openDbServer();
        for (const key of ['ai.providerEgress', 'ai.provider_egress', 'providerEgress']) dbServer.insert(settings).values({ key, value: ${JSON.stringify(row)} }).run();
        const m = await import(${JSON.stringify(egress)});
        const outcome = m.prepareProviderEgress({ provider: 'anthropic', input: m.syntheticTrialInput('referto-endocrinologia').input });
        console.log(JSON.stringify({ outcome, settings: m.readProviderEgressSettings() }));`;
    try {
        const result = spawnSync(process.execPath, [...inherited, '--input-type=module', '--eval', program],
            { encoding: 'utf8', env: { ...process.env, MEDIFLOW_DATA_DIR: childDir, MEDIFLOW_E2E_DISABLE_LEGACY_COPY: '1' } });
        assert.equal(result.status, 0, result.stderr);
        const seen = JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '{}');
        assert.deepEqual(seen.outcome, { kind: 'denied', reason: 'provider_disabled' });
        assert.deepEqual(seen.settings, { enabled: { openai: false, anthropic: false }, declaration: null });
    } finally { rmSync(childDir, { recursive: true, force: true }); }
    assert.equal(readProviderEgressSettings().enabled.anthropic, true);
});

test('minaccia 4: date e identificativi in chiaro nei byte finali fermano l’uscita', async () => {
    enable();
    changeProviderEgressSettings({ kind: 'declare', declaration: DECLARATION });
    const trial = sendable(prepareProviderEgress({ provider: 'anthropic', input: synthetic() }));
    assert.deepEqual(egressIdentifierSpans({ text: JSON.parse(trial.body).messages[0].content }), []);
    const leaks = [
        `${synthetic()}\nNato il 17/03/1948.`,
        expandDemoIdentifiers('Paziente CF_TEST_00000007 con febbre.'),
        `Paziente ${demoIdentifier(7).replace(/^(.{11})/u, '$1\u200B')} con febbre.`,
        `Paziente ${wideIdentifier(7)} con febbre.`,
        'Visita del 17​/03/1948.',
        'Telefono 300 0000001.',
    ];
    for (const input of leaks) {
        assert.deepEqual(prepareProviderEgress({ provider: 'anthropic', input }), { kind: 'denied', reason: 'identifiers_in_clear' }, input);
    }
    assert.deepEqual(prepareProviderEgress({ provider: 'anthropic', input: 'Il signor Qai Casom ha febbre.', known: { names: ['Qai Casom'] } }),
        { kind: 'denied', reason: 'identifiers_in_clear' });
    const forged = { ...trial, body: trial.body.replace('[1.1]', expandDemoIdentifiers('[1.1] CF_TEST_00000007')) };
    await assert.rejects(sendToProvider(forged, sha256(forged.body)));
    assert.equal(calls.length, 0);
});

test('minaccia 5: senza audit scritto non parte nulla', async () => {
    enable();
    const egress = sendable(prepareProviderEgress({ provider: 'anthropic', input: synthetic() }));
    const blocked = join(dir, 'non-una-cartella');
    writeFileSync(blocked, '');
    process.env.MEDIFLOW_DATA_DIR = blocked;
    try {
        await assert.rejects(sendToProvider(egress, sha256(egress.body)));
    } finally { process.env.MEDIFLOW_DATA_DIR = dir; }
    assert.equal(calls.length, 0);
    changeProviderEgressSettings({ kind: 'provider', provider: 'anthropic', enabled: false });
    await assert.rejects(sendToProvider(egress, sha256(egress.body)));
    assert.equal(calls.length, 0);
    enable();
    await sendToProvider(egress, sha256(egress.body));
    const record = JSON.parse(readFileSync(auditPath, 'utf8').trim().split('\n').at(-1) ?? '{}');
    assert.deepEqual({ ...record, timestamp: null }, { timestamp: null, payloadSha256: sha256(egress.body), lane: 'dossier_step_entries',
        provider: 'anthropic', model: 'claude-opus-5-5', dataClass: 'synthetic', status: 'sent' });
    assert.equal(calls[0].auditedBefore, true);
});
