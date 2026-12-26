import { demoIdentifier } from '../fixtures/demo-identifiers.mjs';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { installLoopbackIngress } from '../security/loopback-ingress.mjs';
import { readSqliteArchiveGeneration } from '../archive-generation';
import { createAgentMandateStore } from '../agent-mandate-store';
import { createAgentPairingStore } from '../agent-pairing-store';
import { issueSyntheticWebSessionContext, retireSyntheticWebSession } from '../security/web-auth-lifecycle-owner-test-fixture';
import { resolve } from '../security/web-auth-lifecycle-owner-adapter';
import { confirmDesktopRequest, inspectDesktopRequest, previewDesktopRequest } from '../security/desktop-chat-owner-port';
import { startFakeLocalVoice } from '../local-voice/fake-service.test-support.ts';
import { createLocalVoiceBridge } from '../local-voice/web-bridge';
import { readVoiceSource, shareVoiceSource } from './voice-release';
import { clinicalDayInRome } from '../clinical-date';
import type { ClinicalProjection } from './release-contract';
import { PROPOSAL_OPERATIONS } from '../../packages/aip/src/desktop-chat-channel';

const cli = fileURLToPath(new URL('../../scripts/desktop-chat-mcp-stdio.mjs', import.meta.url));
function stdio(t: TestContext, args: string[], env: NodeJS.ProcessEnv) {
    const child = spawn(process.execPath, [cli, 'stdio', ...args], { env, stdio: 'pipe' });
    const output: string[] = [];
    child.stderr.on('data', data => output.push(data.toString()));
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let sequence = 0;
    async function send(method: string, params: unknown) {
        const id = ++sequence;
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        const result = await lines.next();
        assert.equal(result.done, false, output.join(''));
        output.push(result.value!);
        const frame = JSON.parse(result.value!);
        assert.equal(frame.id, id);
        return frame;
    }
    const exited = new Promise<void>(done => child.once('close', () => done()));
    t.after(async () => { child.stdin.end(); await exited; });
    const call = async (name: string, input: unknown) => (await send('tools/call', { name, arguments: input })).result;
    return { send, call, output, notify() { child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n'); } };
}

const SPOKEN = [
    { speaker: 'patient' as const, text: 'Mi chiamo Nomeqaf Inventato.' },
    { speaker: 'patient' as const, text: 'Prendo il ramipril 5 milligrammi, anzi 10 milligrammi ogni mattina.' },
    { speaker: 'doctor' as const, text: 'Pressione 135 su 85.' },
];

test('a reviewed recording reaches the chat only as approved facts bound to its revision', { timeout: 90000 }, async t => {
    const root = mkdtempSync(join(tmpdir(), 'desktop voice '));
    process.env.MEDIFLOW_DATA_DIR = root;
    process.env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY = '1';
    const env = { ...process.env, MEDIFLOW_DESKTOP_CREDENTIALS: join(root, 'host credentials') };
    const { openDbServer, dbServer } = await import('../db-server.ts');
    const database = openDbServer();
    const generation = readSqliteArchiveGeneration(database);
    const actor = 'synthetic-voice-doctor', patientId = 'voice-subject-sentinel', otherPatient = 'voice-other-sentinel';
    database.prepare('INSERT INTO users(id,username,role,password_hash,encrypted_master_key,salt) VALUES (?,?,?,?,?,?)')
        .run(actor, actor, 'admin', 'synthetic', 'synthetic', 'synthetic');
    for (const id of [patientId, otherPatient]) database.prepare('INSERT INTO patients(id,tax_code,first_name,last_name,address) VALUES (?,?,?,?,?)')
        .run(id, id === patientId ? demoIdentifier(1) : demoIdentifier(63), 'PrivateGiven', 'PrivateFamily', 'PrivateAddress');
    database.prepare("INSERT INTO drugs(aic,name,atc) VALUES ('000000901','RAMIPRIL SINTETICO','C09AA05')").run();
    database.prepare("INSERT INTO therapies(id,patient_id,drug_name,atc,dosage,status,start_date) VALUES ('rx',?,'Ramipril','C09AA05','5 mg','active',unixepoch())").run(patientId);
    database.prepare("INSERT INTO therapies(id,patient_id,drug_name,active_principle,atc,dosage,status,start_date) VALUES ('rx-old',?,'Ramipril Sintetico','ramipril','C09AA05','2.5 mg','completed',unixepoch())").run(patientId);
    const web = issueSyntheticWebSessionContext({ id: actor, username: actor, role: 'admin' }, 'desktop-voice');
    const session = resolve(web.session.id, web.controlId);
    assert(session.status === 'active');

    const secret = randomBytes(32).toString('hex');
    const service = await startFakeLocalVoice({ secret, lines: SPOKEN });
    const bridge = createLocalVoiceBridge({ endpoint: () => ({ url: service.url, secret }) });
    const caller = { session: session.projection.id, visit: randomUUID() };
    const subject = 'paziente:' + patientId;
    const catalog = (system: 'ATC' | 'ICD-11', code: string) => system === 'ATC' && Boolean(database.prepare('SELECT 1 FROM drugs WHERE atc=?').get(code));
    const share = (text: string | null, as = caller, to = subject) => shareVoiceSource(database, bridge, as, voiceId, { subject: to, text }, catalog);

    const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk = keys.publicKey.export({ format: 'jwk' });
    const publicKey = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]).toString('base64');
    installLoopbackIngress();
    const pairing = await import('../../app/api/agent/v1/pairings/route.ts');
    const context = await import('../../app/api/agent/v1/context/route.ts');
    const desktop = await import('../../app/api/agent/v1/desktop-chat/route.ts');
    const api = createServer(async (req, res) => {
        const controller = new AbortController();
        res.on('close', () => controller.abort());
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const request = new Request('http://127.0.0.1' + req.url, { signal: controller.signal, headers: req.headers as Record<string, string>,
            method: req.method, body: req.method === 'POST' ? Buffer.concat(chunks).toString() : undefined });
        const response = req.url?.startsWith('/api/agent/v1/pairings') ? await pairing[req.method === 'POST' ? 'POST' : 'GET'](request)
            : req.url === '/api/agent/v1/context' ? await context.GET(request) : await desktop.POST(request);
        res.writeHead(response.status, Object.fromEntries(response.headers));
        if (response.body) {
            const reader = response.body.getReader();
            for (let next = await reader.read(); !next.done; next = await reader.read()) res.write(next.value);
        }
        res.end();
    });
    await new Promise<void>(done => api.listen(0, '127.0.0.1', done));
    const address = api.address(); assert(address && typeof address === 'object');
    const origin = 'http://127.0.0.1:' + address.port;
    t.after(async () => { api.close(); await service.close(); retireSyntheticWebSession(web.session); dbServer.$client.close(); rmSync(root, { force: true, recursive: true }); });

    const created = await bridge.create(caller, { subject, mode: 'visit' });
    assert.equal(created.status, 200);
    const voiceId = (created.body as { id: string }).id;
    const reviewed = SPOKEN.map(line => (line.speaker === 'doctor' ? 'Medico: ' : 'Paziente: ') + line.text).join('\n');
    assert.deepEqual(await share(reviewed), { status: 409, body: { error: 'review-required' } });
    assert.equal(readVoiceSource(caller.session), null);
    assert.deepEqual(await share(reviewed, caller, 'prima-visita:' + randomUUID()), { status: 409, body: { error: 'subject-mismatch' } });
    assert.equal((await bridge.command(caller, voiceId, subject, 'stop')).status, 200);
    assert.deepEqual(await share(reviewed, { ...caller, visit: randomUUID() }), { status: 404, body: { error: 'session-not-found' } });
    assert.deepEqual(await share(reviewed, caller, 'paziente:' + otherPatient), { status: 404, body: { error: 'session-not-found' } });
    assert.equal(readVoiceSource(caller.session), null);
    const ago = (days: number) => new Date(Date.parse(clinicalDayInRome()) - days * 86_400_000).toISOString().slice(0, 10);
    for (const day of ['2025-02-29', '2025-07-17T10:00', ago(-1), ago(3651)]) {
        const reply = await shareVoiceSource(database, bridge, caller, voiceId, { subject, text: reviewed, day }, catalog);
        assert.notEqual(reply.status, 204);
        assert.equal(readVoiceSource(caller.session), null);
    }
    for (const days of [1, 3650]) {
        const reply = await shareVoiceSource(database, bridge, caller, voiceId, { subject, text: reviewed, day: ago(days) }, catalog);
        assert.equal(reply.status, 204);
        assert.deepEqual(readVoiceSource(caller.session)?.candidates.map(item => item.kind === 'candidate' && item.dayOffset), Array(3).fill(-days));
    }
    assert.deepEqual(await share('Buongiorno'), { status: 422, body: { error: 'no-facts' } });
    assert.equal(readVoiceSource(caller.session), null);
    assert.deepEqual(await share(reviewed), { status: 204, body: null });
    assert.equal(readVoiceSource('another-web-session'), null);
    const first = readVoiceSource(caller.session)!;
    assert.deepEqual(first.candidates.map(item => item.kind === 'candidate' && item.value), [
        { kind: 'therapy', atc: 'C09AA05', status: 'active', dose: 10, unit: 'mg' },
        { kind: 'measurement', loinc: '8480-6', value: 135, unit: 'mm[Hg]' },
        { kind: 'measurement', loinc: '8462-4', value: 85, unit: 'mm[Hg]' },
    ]);
    assert.equal(first.unrepresented, true);

    const result = await promisify(execFile)(process.execPath, [cli, 'collega', 'claude_desktop', origin], { env });
    const { requestId, code } = JSON.parse(result.stdout);
    const mandate = createAgentMandateStore(database).create({ id: randomUUID(), durationMs: 120000, provider: 'anthropic',
        operations: ['chat.claude', 'visita.apri', 'visita.nota', 'visita.chiudi', ...PROPOSAL_OPERATIONS], allowsClinicalEgress: true, publicKey,
        wrappedPrivateKey: 'ENC:' + 'A'.repeat(16) + ':' + 'A'.repeat(64) }, actor, generation);
    createAgentPairingStore(database).approve(requestId, code, mandate.id, actor, generation);
    const chat = stdio(t, ['claude_desktop', origin, requestId], env);
    await chat.send('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'synthetic', version: '1' } });
    chat.notify();
    assert.equal((await chat.call('mediflow_richiedi', { operation: 'recorded_visit',
        segments: [{ kind: 'candidate', dayOffset: 0, value: { kind: 'checkup', status: 'planned' } }] })).isError, true);
    const ask = async () => JSON.parse((await chat.call('mediflow_richiedi', { operation: 'recorded_visit' })).content[0].text).request as string;
    const select = () => ({ patientId, archiveGeneration: generation, selectionEpoch: 1, visitId: null });
    const lifetime = new AbortController();
    t.after(() => lifetime.abort());
    const tabKey = randomUUID();
    const prepare = (id: string, approved: number[], selection = select) => previewDesktopRequest(id, session.projection, generation, tabKey,
        lifetime.signal, { patientId: selection().patientId, patientVersion: 1, diagnoses: null, documentId: null, page: 0, approved },
        database, selection, catalog, () => null);
    const receipts = () => database.prepare(`SELECT outcome,subject_ref AS subject,mandate_ref AS mandate,model_provider AS provider,redacted_metadata AS metadata
        FROM audit_events WHERE event_type='agent.operation.attempted' AND redacted_metadata LIKE '%desktop_chat_release%' ORDER BY rowid`).all() as
        { outcome: string; subject: string; mandate: string; provider: string; metadata: string }[];

    const elsewhere = await ask();
    assert.throws(() => inspectDesktopRequest(elsewhere, session.projection, generation, otherPatient));
    await assert.rejects(prepare(elsewhere, [0]));
    const otherChart = await ask();
    await assert.rejects(prepare(otherChart, [0], () => ({ ...select(), patientId: otherPatient })));

    const request = await ask();
    assert.deepEqual(inspectDesktopRequest(request, session.projection, generation, patientId).segments, first.candidates);
    const preview = await prepare(request, [0, 1]);
    const delivery = confirmDesktopRequest(request, session.projection, tabKey, preview.sha256);
    const read = await chat.call('mediflow_leggi', { request, delivery });
    assert.equal(read.content[0].text, preview.json);
    const projection: ClinicalProjection = JSON.parse(preview.json);
    assert.equal(projection.operation, 'recorded_visit');
    assert.equal(projection.coverage, 'partial');
    assert.deepEqual(projection.facts.map(f => f.value), [
        { kind: 'therapy', atc: 'C09AA05', status: 'active', dose: 10, unit: 'mg' },
        { kind: 'measurement', loinc: '8480-6', value: 135, unit: 'mm[Hg]' }]);
    assert.deepEqual(receipts().map(({ metadata, ...row }) => ({ ...row, flags: JSON.parse(metadata).flags })), [{ outcome: 'success',
        subject: first.ref, mandate: mandate.id, provider: 'anthropic', flags: ['desktop_chat_release', 'host:claude_desktop', 'operation:recorded_visit'] }]);

    const proposal = { version: 1, type: 'visit_note', action: 'refine', draftRevision: 0, patient: projection.patient, source: projection.source,
        revision: projection.revision, items: projection.facts.map(({ fact, reporters }) => ({ fact, reporters, routing: { disposition: 'patient_fact', section: 'findings' } })) };
    const awaitingChoice = await ask();
    assert.deepEqual(inspectDesktopRequest(awaitingChoice, session.projection, generation, patientId).segments, first.candidates);
    assert.deepEqual(await share(reviewed.replace('anzi 10', 'anzi 20')), { status: 204, body: null });
    assert.notEqual(readVoiceSource(caller.session)!.ref, first.ref);
    await assert.rejects(prepare(awaitingChoice, [0]), 'la scelta è legata al fatto che il medico ha visto, non alla posizione nella nuova revisione');
    assert.equal((await chat.call('mediflow_bozza_visita', { request, proposal })).isError, true);

    const unread = await ask();
    inspectDesktopRequest(unread, session.projection, generation, patientId);
    const fresh = await prepare(unread, [0]);
    assert.deepEqual((JSON.parse(fresh.json) as ClinicalProjection).facts.map(f => f.value),
        [{ kind: 'therapy', atc: 'C09AA05', status: 'active', dose: 20, unit: 'mg' }]);
    const unreadDelivery = confirmDesktopRequest(unread, session.projection, tabKey, fresh.sha256);
    const corrected = readVoiceSource(caller.session)!;
    assert.deepEqual(await share(reviewed.replace('anzi 10', 'anzi 20').replace('Nomeqaf', 'Nomedemov')), { status: 204, body: null });
    assert.deepEqual(readVoiceSource(caller.session)!.candidates, corrected.candidates);
    assert.equal((await chat.call('mediflow_leggi', { request: unread, delivery: unreadDelivery })).isError, true);
    assert.deepEqual(receipts().slice(1).map(row => [row.outcome, row.subject]), [['denied', corrected.ref]]);

    assert.equal((await bridge.discard(caller, voiceId, subject)).status, 204);
    assert.equal(readVoiceSource(caller.session), null);
    const afterTake = await ask();
    assert.throws(() => inspectDesktopRequest(afterTake, session.projection, generation, patientId));

    const wire = chat.output.join('\n');
    const audit = JSON.stringify(database.prepare('SELECT * FROM audit_events').all());
    for (const sentinel of [patientId, otherPatient, actor, 'CF_TEST_00000001', demoIdentifier(1), 'PrivateGiven', 'PrivateFamily', 'Nomeqaf', 'Inventato', 'chiamo',
        'milligrammi', 'anzi', 'mattina', 'Pressione', 'Ramipril', voiceId, first.ref, corrected.ref, caller.session]) {
        assert(!wire.includes(sentinel), 'private value on stdio: ' + sentinel);
    }
    for (const sentinel of ['Nomeqaf', 'Inventato', 'milligrammi', 'Pressione', 'Ramipril', voiceId]) assert(!audit.includes(sentinel), 'text in audit: ' + sentinel);
});
